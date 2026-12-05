package main

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os/exec"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

var (
	wifiLogMu sync.Mutex
	wifiLogs  []string
)

func logWifiEvent(format string, args ...any) {
	msg := fmt.Sprintf("[%s] %s", time.Now().Format("15:04:05"), fmt.Sprintf(format, args...))
	wifiLogMu.Lock()
	wifiLogs = append(wifiLogs, msg)
	if len(wifiLogs) > 100 {
		wifiLogs = wifiLogs[len(wifiLogs)-100:]
	}
	wifiLogMu.Unlock()
}

func getWifiLogs() []string {
	wifiLogMu.Lock()
	defer wifiLogMu.Unlock()
	out := make([]string, len(wifiLogs))
	copy(out, wifiLogs)
	return out
}

func clearWifiLogs() {
	wifiLogMu.Lock()
	wifiLogs = nil
	wifiLogMu.Unlock()
}

type LeaseInfo struct {
	MAC     string `json:"mac"`
	IP      string `json:"ip"`
	FwdPort int    `json:"fwdPort"`
}

type WifiRoomInfo struct {
	SessionId string      `json:"sessionId"`
	Clients   int         `json:"clients"`
	NextIP    byte        `json:"nextIp"`
	HasSoftAP bool        `json:"hasSoftAP"`
	Leases    []LeaseInfo `json:"leases"`
}

type BLERoomInfo struct {
	SessionId string `json:"sessionId"`
	Clients   int    `json:"clients"`
}

type ConnectedDeviceInfo struct {
	ID         string `json:"id"`
	Kind       string `json:"kind"`
	SessionId  string `json:"sessionId"`
	RemoteAddr string `json:"remoteAddr"`
}

type GatewayStatusResponse struct {
	Port          string                `json:"port"`
	PublicMode    bool                  `json:"publicMode"`
	BridgeEnabled bool                  `json:"bridgeEnabled"`
	RoomCount     int                   `json:"roomCount"`
	BLERoomCount  int                   `json:"bleRoomCount"`
	GlobalNextIP  byte                  `json:"globalNextIp"`
	GlobalLeases  []LeaseInfo           `json:"globalLeases"`
	WifiRooms     []WifiRoomInfo        `json:"wifiRooms"`
	BLERooms      []BLERoomInfo         `json:"bleRooms"`
	WifiDevices   []ConnectedDeviceInfo `json:"wifiDevices"`
	BLEDevices    []ConnectedDeviceInfo `json:"bleDevices"`
	WifiLogs      []string              `json:"wifiLogs"`
	Bumble        BumbleStatus          `json:"bumble"`
}

func setLocalCORS(w http.ResponseWriter) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
}

func collectWifiRooms() []WifiRoomInfo {
	roomsMutex.Lock()
	roomPtrs := make([]*Room, 0, len(rooms))
	for _, r := range rooms {
		roomPtrs = append(roomPtrs, r)
	}
	roomsMutex.Unlock()

	dhcpMutex.Lock()
	portMap := make(map[string]int, len(globalIPToPort))
	for k, v := range globalIPToPort {
		portMap[k] = v
	}
	dhcpMutex.Unlock()

	out := make([]WifiRoomInfo, 0, len(roomPtrs))
	for _, r := range roomPtrs {
		r.Lock()
		leases := make([]LeaseInfo, 0, len(r.MacToIP))
		for mac, ip := range r.MacToIP {
			ipStr := ip.String()
			leases = append(leases, LeaseInfo{
				MAC:     mac,
				IP:      ipStr,
				FwdPort: portMap[ipStr],
			})
		}
		sort.Slice(leases, func(i, j int) bool { return leases[i].IP < leases[j].IP })
		out = append(out, WifiRoomInfo{
			SessionId: r.SessionId,
			Clients:   len(r.Clients),
			NextIP:    r.NextIP,
			HasSoftAP: r.apOwner != nil,
			Leases:    leases,
		})
		r.Unlock()
	}
	sort.Slice(out, func(i, j int) bool { return out[i].SessionId < out[j].SessionId })
	return out
}

func collectGlobalLeases() (byte, []LeaseInfo) {
	dhcpMutex.Lock()
	defer dhcpMutex.Unlock()
	out := make([]LeaseInfo, 0, len(globalMacToIP))
	for mac, ip := range globalMacToIP {
		ipStr := ip.String()
		out = append(out, LeaseInfo{
			MAC:     mac,
			IP:      ipStr,
			FwdPort: globalIPToPort[ipStr],
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].IP < out[j].IP })
	return globalNextIP, out
}

func collectBLERooms() []BLERoomInfo {
	bleRoomsMutex.Lock()
	defer bleRoomsMutex.Unlock()
	out := make([]BLERoomInfo, 0, len(bleRooms))
	for _, tr := range bleRooms {
		tr.Lock()
		out = append(out, BLERoomInfo{
			SessionId: tr.SessionId,
			Clients:   len(tr.Clients),
		})
		tr.Unlock()
	}
	sort.Slice(out, func(i, j int) bool { return out[i].SessionId < out[j].SessionId })
	return out
}

func collectWifiDevices() []ConnectedDeviceInfo {
	roomsMutex.Lock()
	roomPtrs := make([]*Room, 0, len(rooms))
	for _, r := range rooms {
		roomPtrs = append(roomPtrs, r)
	}
	roomsMutex.Unlock()

	out := make([]ConnectedDeviceInfo, 0)
	for _, r := range roomPtrs {
		r.Lock()
		for c := range r.Clients {
			out = append(out, ConnectedDeviceInfo{
				ID:         c.ID,
				Kind:       "wifi",
				SessionId:  c.RoomId,
				RemoteAddr: c.RemoteAddr,
			})
		}
		r.Unlock()
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

func collectBLEDevices() []ConnectedDeviceInfo {
	bleRoomsMutex.Lock()
	roomPtrs := make([]*BLERoom, 0, len(bleRooms))
	for _, tr := range bleRooms {
		roomPtrs = append(roomPtrs, tr)
	}
	bleRoomsMutex.Unlock()

	out := make([]ConnectedDeviceInfo, 0)
	for _, tr := range roomPtrs {
		tr.Lock()
		for c := range tr.Clients {
			out = append(out, ConnectedDeviceInfo{
				ID:         c.ID,
				Kind:       "ble",
				SessionId:  c.RoomId,
				RemoteAddr: c.RemoteAddr,
			})
		}
		tr.Unlock()
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

func handleStatusAPI(w http.ResponseWriter, r *http.Request) {
	setLocalCORS(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}

	wifiRooms := collectWifiRooms()
	bleRoomList := collectBLERooms()
	nextIP, globalLeases := collectGlobalLeases()

	bridgeMutex.Lock()
	bridge := bridgeEnabled
	bridgeMutex.Unlock()

	var bumbleStat BumbleStatus
	if !isPublicMode() {
		bumbleStat = bumbleMgr.status()
	}

	resp := GatewayStatusResponse{
		Port:          gatewayPort(),
		PublicMode:    isPublicMode(),
		BridgeEnabled: bridge,
		RoomCount:     len(wifiRooms),
		BLERoomCount:  len(bleRoomList),
		GlobalNextIP:  nextIP,
		GlobalLeases:  globalLeases,
		WifiRooms:     wifiRooms,
		BLERooms:      bleRoomList,
		WifiDevices:   collectWifiDevices(),
		BLEDevices:    collectBLEDevices(),
		WifiLogs:      getWifiLogs(),
		Bumble:        bumbleStat,
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
}

func guardLocalPost(w http.ResponseWriter, r *http.Request) bool {
	setLocalCORS(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return false
	}
	if isPublicMode() {
		http.Error(w, "Disabled in public mode", http.StatusForbidden)
		return false
	}
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return false
	}
	return true
}

func handleBLEStartAPI(w http.ResponseWriter, r *http.Request) {
	if !guardLocalPost(w, r) {
		return
	}
	var body struct {
		Transport string `json:"transport"`
		Name      string `json:"name"`
		MAC       string `json:"mac"`
		Service   string `json:"service"`
		Char      string `json:"char"`
		Value     string `json:"value"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	if err := bumbleMgr.startWithOptions(
		strings.TrimSpace(body.Transport),
		strings.TrimSpace(body.Name),
		strings.TrimSpace(body.MAC),
		strings.TrimSpace(body.Service),
		strings.TrimSpace(body.Char),
		strings.TrimSpace(body.Value),
	); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	handleStatusAPI(w, r)
}

func handleBLEStopAPI(w http.ResponseWriter, r *http.Request) {
	if !guardLocalPost(w, r) {
		return
	}
	bumbleMgr.stop()
	handleStatusAPI(w, r)
}

func handleBLEProbeAPI(w http.ResponseWriter, r *http.Request) {
	if !guardLocalPost(w, r) {
		return
	}
	bumbleMgr.probeBumble()
	handleStatusAPI(w, r)
}

func handleBLEDevicesAPI(w http.ResponseWriter, r *http.Request) {
	if !guardLocalPost(w, r) {
		return
	}
	var body struct {
		BleVirtualDevices []BLEVirtualDevice `json:"bleVirtualDevices"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		http.Error(w, "Invalid JSON payload", http.StatusBadRequest)
		return
	}
	bumbleMgr.setVirtualDevices(body.BleVirtualDevices)
	handleStatusAPI(w, r)
}

func handleBridgeToggleAPI(w http.ResponseWriter, r *http.Request) {
	if !guardLocalPost(w, r) {
		return
	}
	bridgeMutex.Lock()
	bridgeEnabled = !bridgeEnabled
	enabled := bridgeEnabled
	bridgeMutex.Unlock()
	logWifiEvent("Routing mode switched to %s", map[bool]string{true: "TAP Bridge", false: "gVisor NAT"}[enabled])
	handleStatusAPI(w, r)
}

func handleWifiKickAPI(w http.ResponseWriter, r *http.Request) {
	if !guardLocalPost(w, r) {
		return
	}
	var body struct {
		SessionId string `json:"sessionId"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	sid := strings.TrimSpace(body.SessionId)

	roomsMutex.Lock()
	room, ok := rooms[sid]
	if ok {
		delete(rooms, sid)
	}
	roomsMutex.Unlock()

	if ok && room != nil {
		logWifiEvent("Closed Wi-Fi room %s (%d clients)", sid, len(room.Clients))
		room.Lock()
		for c := range room.Clients {
			_ = c.Conn.Close()
		}
		room.Clients = make(map[*Client]bool)
		if room.Cancel != nil {
			room.Cancel()
		}
		room.Unlock()
	}
	handleStatusAPI(w, r)
}

func handleDHCPResetAPI(w http.ResponseWriter, r *http.Request) {
	if !guardLocalPost(w, r) {
		return
	}
	var body struct {
		MAC string `json:"mac"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	mac := strings.ToLower(strings.TrimSpace(body.MAC))

	dhcpMutex.Lock()
	if mac != "" {
		delete(globalMacToIP, mac)
		logWifiEvent("Released DHCP lease for %s", mac)
	} else {
		globalMacToIP = make(map[string]net.IP)
		globalNextIP = 2
		logWifiEvent("Reset all DHCP leases (next IP 192.168.4.2)")
	}
	dhcpMutex.Unlock()
	handleStatusAPI(w, r)
}

func handleDHCPAssignAPI(w http.ResponseWriter, r *http.Request) {
	if !guardLocalPost(w, r) {
		return
	}
	var body struct {
		MAC string `json:"mac"`
		IP  string `json:"ip"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	mac := strings.ToLower(strings.TrimSpace(body.MAC))
	parsed := net.ParseIP(strings.TrimSpace(body.IP)).To4()
	if mac == "" || parsed == nil {
		http.Error(w, "Valid MAC and IPv4 address required", http.StatusBadRequest)
		return
	}
	dhcpMutex.Lock()
	globalMacToIP[mac] = parsed
	dhcpMutex.Unlock()
	logWifiEvent("Assigned static DHCP IP %s -> %s", mac, parsed.String())
	handleStatusAPI(w, r)
}

func handleBLEKickAPI(w http.ResponseWriter, r *http.Request) {
	if !guardLocalPost(w, r) {
		return
	}
	var body struct {
		SessionId string `json:"sessionId"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	sid := strings.TrimSpace(body.SessionId)

	bleRoomsMutex.Lock()
	tr, ok := bleRooms[sid]
	if ok {
		delete(bleRooms, sid)
	}
	bleRoomsMutex.Unlock()

	if ok && tr != nil {
		tr.Lock()
		for c := range tr.Clients {
			_ = c.Conn.Close()
		}
		tr.Clients = make(map[*BLERoomClient]bool)
		tr.Unlock()
	}
	handleStatusAPI(w, r)
}

func handleDeviceMoveAPI(w http.ResponseWriter, r *http.Request) {
	if !guardLocalPost(w, r) {
		return
	}
	var body struct {
		ClientID   string `json:"clientId"`
		Kind       string `json:"kind"`
		TargetRoom string `json:"targetRoom"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	cid := strings.TrimSpace(body.ClientID)
	target := strings.TrimSpace(body.TargetRoom)
	if cid == "" || target == "" {
		http.Error(w, "clientId and targetRoom required", http.StatusBadRequest)
		return
	}

	if body.Kind == "ble" {
		bleRoomsMutex.Lock()
		var found *BLERoomClient
		var oldRoom *BLERoom
		for _, tr := range bleRooms {
			tr.Lock()
			for c := range tr.Clients {
				if c.ID == cid {
					found = c
					oldRoom = tr
					break
				}
			}
			tr.Unlock()
			if found != nil {
				break
			}
		}
		if found == nil {
			bleRoomsMutex.Unlock()
			http.Error(w, "BLE device not found", http.StatusNotFound)
			return
		}
		newRoom, ok := bleRooms[target]
		if !ok {
			newRoom = &BLERoom{SessionId: target, Clients: make(map[*BLERoomClient]bool)}
			bleRooms[target] = newRoom
		}
		if oldRoom != nil && oldRoom != newRoom {
			oldRoom.Lock()
			delete(oldRoom.Clients, found)
			empty := len(oldRoom.Clients) == 0
			oldSid := oldRoom.SessionId
			oldRoom.Unlock()
			if empty {
				delete(bleRooms, oldSid)
			}
		}
		newRoom.Lock()
		newRoom.Clients[found] = true
		newRoom.Unlock()
		found.RoomId = target
		found.CurrentRoom = newRoom
		bleRoomsMutex.Unlock()

		found.WriteMutex.Lock()
		_ = found.Conn.WriteMessage(websocket.TextMessage, []byte("SET_ROOM:"+target))
		found.WriteMutex.Unlock()
		logWifiEvent("Moved BLE device %s to room %s", cid, target)
		handleStatusAPI(w, r)
		return
	}

	// Wi-Fi device: notify frontend with SET_ROOM:<target> so it updates UI & reconnects
	roomsMutex.Lock()
	var foundWifi *Client
	for _, rm := range rooms {
		rm.Lock()
		for c := range rm.Clients {
			if c.ID == cid {
				foundWifi = c
				break
			}
		}
		rm.Unlock()
		if foundWifi != nil {
			break
		}
	}
	roomsMutex.Unlock()
	if foundWifi == nil {
		http.Error(w, "Wi-Fi device not found", http.StatusNotFound)
		return
	}
	foundWifi.RoomId = target
	foundWifi.WriteMutex.Lock()
	_ = foundWifi.Conn.WriteMessage(websocket.TextMessage, []byte("SET_ROOM:"+target))
	foundWifi.WriteMutex.Unlock()
	logWifiEvent("Forwarded SET_ROOM:%s to Wi-Fi device %s", target, cid)
	handleStatusAPI(w, r)
}

func handleLogsClearAPI(w http.ResponseWriter, r *http.Request) {
	if !guardLocalPost(w, r) {
		return
	}
	var body struct {
		Target string `json:"target"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	if body.Target == "wifi" {
		clearWifiLogs()
	} else if body.Target == "ble" {
		bumbleMgr.clearLogs()
	}
	handleStatusAPI(w, r)
}

func openBrowser(url string) {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "linux":
		cmd = exec.Command("xdg-open", url)
	case "darwin":
		cmd = exec.Command("open", url)
	case "windows":
		cmd = exec.Command("cmd", "/c", "start", url)
	default:
		return
	}
	if err := cmd.Start(); err != nil {
		fmt.Printf("[GUI] Could not launch browser automatically (%v). Open %s manually.\n", err, url)
	}
}

func handleGUIDashboard(w http.ResponseWriter, r *http.Request) {
	if isPublicMode() {
		http.Error(w, "OpenHW Gateway (public mode)", http.StatusOK)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = w.Write([]byte(guiDashboardHTML))
}

const guiDashboardHTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>OpenHW Unified Gateway</title>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  :root { color-scheme: dark; font-family: system-ui, -apple-system, sans-serif; }
  body { margin: 0; background: #0f172a; color: #f8fafc; padding: 20px; overflow-x: hidden; }
  .wrap { max-width: 1120px; margin: 0 auto; display: grid; gap: 16px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(460px, 1fr)); gap: 16px; align-items: start; }
  @media (max-width: 540px) { .grid { grid-template-columns: 1fr; } }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 10px; padding: 16px; min-width: 0; }
  h1 { margin: 0 0 4px; font-size: 20px; }
  h2 { margin: 0 0 12px; font-size: 13px; color: #94a3b8; text-transform: uppercase; letter-spacing: .05em; }
  h3 { margin: 14px 0 8px; font-size: 12px; color: #cbd5e1; text-transform: uppercase; letter-spacing: .04em; }
  .row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; }
  .controls { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .badge { padding: 3px 9px; border-radius: 999px; font-size: 12px; font-weight: 600; display: inline-block; }
  .ok { background: rgba(34,197,94,.18); color: #4ade80; }
  .warn { background: rgba(245,158,11,.18); color: #fbbf24; }
  .off { background: rgba(148,163,184,.18); color: #cbd5e1; }
  button, select, input { background: #0f172a; color: #f8fafc; border: 1px solid #475569; border-radius: 6px; padding: 6px 10px; font-size: 12px; }
  button { cursor: pointer; }
  button.primary { background: #2563eb; border-color: #3b82f6; }
  button.danger { background: #991b1b; border-color: #dc2626; }
  button.sm { padding: 3px 8px; font-size: 11px; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; margin-top: 6px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #334155; }
  th { color: #94a3b8; font-weight: 600; font-size: 11px; }
  .empty { color: #64748b; font-size: 12px; padding: 6px 0; }
  pre { background: #020617; border: 1px solid #1e293b; border-radius: 6px; padding: 10px; max-height: 220px; overflow-y: auto; white-space: pre-wrap; word-break: break-word; font-size: 11px; margin: 10px 0 0; }
  code { color: #38bdf8; word-break: break-all; }
  .form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 8px; margin-top: 8px; }
  .modal-backdrop { position: fixed; inset: 0; background: rgba(2, 6, 23, 0.78); display: none; align-items: center; justify-content: center; padding: 20px; z-index: 50; }
  .modal-backdrop.open { display: flex; }
  .modal { background: #1e293b; border: 1px solid #475569; border-radius: 12px; max-width: 760px; width: 100%; max-height: 85vh; overflow-y: auto; padding: 20px; }
  .help-item { padding: 10px 0; border-bottom: 1px solid #334155; font-size: 13px; line-height: 1.5; }
  .help-item:last-child { border-bottom: none; }
</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <div class="row">
      <div>
        <h1>OpenHW Unified Gateway</h1>
        <div style="color:#94a3b8;font-size:13px">ESP32 + STM32F4 + Pico W — Wi-Fi, Ethernet &amp; BLE/Bumble Bridge</div>
      </div>
      <div class="controls">
        <button class="sm" onclick="toggleHelp(true)">Help &amp; Examples</button>
        <span id="gwBadge" class="badge ok">Running</span>
      </div>
    </div>
    <p style="font-size:12px;color:#cbd5e1;margin:10px 0 0">
      Network WS: <code id="netUrl">...</code> &nbsp;|&nbsp; BLE WS: <code id="bleUrl">...</code>
    </p>
  </div>

  <div class="grid">
    <!-- Wi-Fi / Ethernet Control -->
    <div class="card">
      <div class="row">
        <h2 style="margin:0">Wi-Fi / Ethernet Control</h2>
        <div class="controls">
          <button onclick="toggleBridge()">Toggle TAP Bridge</button>
          <button class="sm" onclick="resetDHCP('')">Reset All DHCP</button>
        </div>
      </div>
      <div style="margin-top:10px;font-size:13px">
        Mode: <span id="bridgeBadge" class="badge ok">gVisor NAT</span> &nbsp;
        Rooms: <strong id="roomCount">0</strong> &nbsp;
        Next DHCP IP: <code>192.168.4.<span id="nextIp">2</span></code>
      </div>

      <h3>Active Wi-Fi Rooms</h3>
      <div id="wifiRoomsBox" class="empty">No active Wi-Fi rooms.</div>

      <h3>Connected Wi-Fi Devices</h3>
      <div id="wifiDevicesBox" class="empty">No connected Wi-Fi devices.</div>

      <h3>DHCP IP Assignments</h3>
      <div id="leasesBox" class="empty">No active DHCP leases.</div>
      <div class="form-grid" style="margin-top:10px">
        <input id="pinMac" placeholder="MAC (e.g. 24:6f:28:00:00:01)" />
        <input id="pinIp" placeholder="Static IP (e.g. 192.168.4.50)" />
        <button onclick="assignDHCP()">Assign Static IP</button>
      </div>

      <div class="row" style="margin-top:14px">
        <h3 style="margin:0">Wi-Fi / Gateway Live Terminal</h3>
        <div class="controls">
          <button class="sm" onclick="clearLogs('wifi')">Clear</button>
          <button class="sm" onclick="downloadLogs('wifi')">Download Log</button>
        </div>
      </div>
      <pre id="wifiLogs">Waiting for Wi-Fi / gateway events...</pre>
    </div>

    <!-- BLE / Bumble & Real Devices -->
    <div class="card">
      <div class="row">
        <h2 style="margin:0">BLE / Bumble &amp; Real Devices (:9544)</h2>
        <div class="controls">
          <span id="bumbleVerBadge" class="badge off">Checking Bumble...</span>
          <button class="sm" onclick="probeBumble()">Refresh Probe</button>
        </div>
      </div>

      <div class="row" style="margin-top:10px">
        <div>
          Status: <span id="bleBadge" class="badge off">Stopped</span>
          <div id="bleMeta" style="font-size:11px;color:#94a3b8;margin-top:4px"></div>
        </div>
        <div class="controls">
          <button class="primary" onclick="startBumble()">Start Bumble</button>
          <button class="danger" onclick="stopBumble()">Stop</button>
        </div>
      </div>

      <div style="margin-top:10px;font-size:12px">
        Host Adapters: <span id="adaptersText" style="color:#94a3b8">Checking...</span>
      </div>

      <div class="form-grid">
        <select id="transportSelect" onchange="syncCustomTransport()">
          <option value="tcp-server:127.0.0.1:9544">Virtual (tcp-server:127.0.0.1:9544)</option>
          <option value="hci-socket:0">Real Adapter (hci-socket:0)</option>
          <option value="usb:0">Real USB Dongle (usb:0)</option>
          <option value="custom">Custom Transport...</option>
        </select>
        <input id="customTransport" placeholder="Transport (e.g. hci-socket:0)" value="tcp-server:127.0.0.1:9544" />
        <input id="bleName" placeholder="Device Name" value="BLE-Sensor-2" />
        <input id="bleMac" placeholder="MAC (e.g. 11:22:33:44:55:67)" value="11:22:33:44:55:67" />
        <input id="bleService" placeholder="Service UUID" value="180F" />
        <input id="bleChar" placeholder="Char UUID" value="2A19" />
        <input id="bleValue" placeholder="Initial Value" value="87" />
        <button onclick="addVirtualBLEDevice()">+ Add Virtual Device</button>
      </div>

      <div class="row" style="margin-top:14px">
        <h3 style="margin:0">Configured Virtual BLE Devices (<span id="bleVDevCount">1</span>)</h3>
        <div class="controls">
          <button class="sm" onclick="exportBLEConfig()">Export Config JSON</button>
          <label style="background:#0f172a;border:1px solid #475569;border-radius:6px;padding:3px 8px;font-size:11px;cursor:pointer">
            Import Config JSON
            <input id="importBleCfgInput" type="file" accept=".json,application/json" onchange="importBLEConfig(event)" style="display:none" />
          </label>
        </div>
      </div>
      <div id="bleVDevsBox" class="empty">Loading devices...</div>

      <h3>Active BLE Rooms (?sessionId=)</h3>
      <div id="bleRoomsBox" class="empty">No active BLE rooms.</div>

      <h3>Connected BLE Devices</h3>
      <div id="bleDevicesBox" class="empty">No connected BLE devices.</div>

      <div style="margin-top:16px;padding-top:12px;border-top:1px solid #334155">
        <div class="row">
          <h3 style="margin:0">OS Built-in BLE Bridge (Keeps OS Bluetooth Active)</h3>
          <span id="osBleMeta" class="muted">Probing bleak/bless...</span>
        </div>
        <div class="controls" style="margin-top:8px">
          <button class="primary" onclick="scanOSBLE()">Scan Real BLE Devices</button>
          <button onclick="syncOSBLEVirtual()">Sync to Virtual BLE</button>
          <input id="osAdvName" placeholder="Advertise Name" value="OpenHW-BLE" style="max-width:150px" />
          <input id="osAdvSvc" placeholder="Service UUID" value="181A" style="max-width:110px" />
          <input id="osAdvChar" placeholder="Char UUID" value="2A6E" style="max-width:110px" />
          <input id="osAdvHex" placeholder="Value Hex" value="32352E3443" style="max-width:120px" />
          <button onclick="startOSAdv()">Start OS Advertise</button>
          <button class="danger" onclick="stopOSAdv()">Stop Advertise</button>
        </div>
        <div id="osBleDevsBox" class="empty" style="margin-top:8px">Click "Scan Real BLE Devices" to discover nearby hardware via built-in Bluetooth.</div>
      </div>

      <div class="row" style="margin-top:14px">
        <h3 style="margin:0">BLE / Bumble Live Terminal</h3>
        <div class="controls">
          <button class="sm" onclick="clearLogs('ble')">Clear</button>
          <button class="sm" onclick="downloadLogs('ble')">Download Log</button>
        </div>
      </div>
      <pre id="logs">Waiting for status...</pre>
    </div>
  </div>
</div>

<div id="helpModal" class="modal-backdrop" onclick="if(event.target===this)toggleHelp(false)">
  <div class="modal">
    <div class="row" style="margin-bottom:10px">
      <h2 style="margin:0;font-size:16px;color:#f8fafc">OpenHW Gateway — Button &amp; Control Guide</h2>
      <button class="sm" onclick="toggleHelp(false)">Close</button>
    </div>
    <div class="help-item">
      <strong>Toggle TAP Bridge</strong> (Wi-Fi / Ethernet)<br/>
      Switches between <code>gVisor NAT</code> (default user-space TCP/IP stack with internet access, zero root needed) and <code>TAP Bridge</code> (Layer-2 host TAP interface for direct LAN IP access).<br/>
      <em>Example:</em> Keep <code>gVisor NAT</code> for normal HTTP/MQTT sketches; switch to <code>TAP Bridge</code> when a host device on your LAN needs to ping the board directly.
    </div>
    <div class="help-item">
      <strong>Active Wi-Fi Rooms &rarr; Close</strong><br/>
      Lists every virtual L2 room (<code>?sessionId=...</code>) and connected board count. Clicking <code>Close</code> disconnects all boards in that room and resets its virtual network.<br/>
      <em>Example:</em> If a board gets stuck in an old Soft-AP state, click <code>Close</code> and re-run the simulation.
    </div>
    <div class="help-item">
      <strong>DHCP IP Assignments &rarr; Assign Static IP / Release / Reset All DHCP</strong><br/>
      Shows MAC &rarr; IP leases handed out by the gateway (<code>192.168.4.x</code>) and their TCP/UDP forward ports. Pin a specific IP before booting a board, release one MAC, or reset the pool.<br/>
      <em>Example:</em> Enter MAC <code>24:6f:28:11:22:33</code> and IP <code>192.168.4.50</code>, click <code>Assign Static IP</code>, then start your ESP32 so it always receives <code>192.168.4.50</code>.
    </div>
    <div class="help-item">
      <strong>Bumble Version &amp; Refresh Probe</strong> (BLE)<br/>
      Checks whether Python <code>bumble</code> is installed and detects host Bluetooth adapters (<code>/sys/class/bluetooth/hci*</code>).<br/>
      <em>Example:</em> If it shows <code>Bumble not installed</code>, run <code>pip install bumble</code> and click <code>Refresh Probe</code>.
    </div>
    <div class="help-item">
      <strong>Transport Selector + Start Bumble / Stop</strong> (BLE)<br/>
      Starts <code>virtual_ble_cli.py</code> as a virtual GATT peripheral (or bridges to a real adapter) on <code>127.0.0.1:9544</code>. Note: if you leave it stopped, the gateway still auto-starts it when a board connects in Host Gateway mode.<br/>
      <em>Examples:</em><br/>
      &bull; <code>tcp-server:127.0.0.1:9544</code> — Virtual BLE GATT sensor in-memory (no hardware needed).<br/>
      &bull; <code>hci-socket:0</code> — Real Linux Bluetooth adapter (<code>hci0</code>) so a real phone can scan/connect.<br/>
      &bull; <code>usb:0</code> — Direct USB Bluetooth dongle via Bumble.
    </div>
    <div class="help-item">
      <strong>Device Name / Service UUID / Char UUID / Initial Value</strong><br/>
      Configures the advertised peripheral started by <code>Start Bumble</code>.<br/>
      <em>Example:</em> Name <code>TempSensor</code>, Service <code>181A</code>, Char <code>2A6E</code>, Value <code>25.4C</code>.
    </div>
    <div class="help-item">
      <strong>Active BLE Rooms (?sessionId=) &rarr; Close</strong><br/>
      Shows multi-user BLE rooms bridged over <code>/api/ble-gateway?sessionId=...</code>. Click <code>Close</code> to clear a room.
    </div>
    <div class="help-item">
      <strong>Live Terminals &rarr; Clear / Download Log</strong><br/>
      Both Wi-Fi and BLE panels have live event terminals. Click <code>Download Log</code> to save <code>openhw-wifi-gateway.log</code> or <code>openhw-ble-gateway.log</code> for debugging.
    </div>
  </div>
</div>

<script>
function toggleHelp(open) {
  document.getElementById('helpModal').classList.toggle('open', !!open);
}
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function syncCustomTransport() {
  const v = document.getElementById('transportSelect').value;
  if (v !== 'custom') document.getElementById('customTransport').value = v;
}
async function refresh() {
  try {
    const r = await fetch('/api/status');
    const s = await r.json();
    document.getElementById('gwBadge').textContent = 'Running';
    document.getElementById('gwBadge').className = 'badge ok';
    document.getElementById('netUrl').textContent = 'ws://127.0.0.1:' + s.port + '/api/network-gateway';
    document.getElementById('bleUrl').textContent = 'ws://127.0.0.1:' + s.port + '/api/ble-gateway';
    document.getElementById('roomCount').textContent = String(s.roomCount || 0);
    document.getElementById('nextIp').textContent = String(s.globalNextIp || 2);

    const bb = document.getElementById('bridgeBadge');
    bb.textContent = s.bridgeEnabled ? 'TAP Bridge' : 'gVisor NAT';
    bb.className = 'badge ' + (s.bridgeEnabled ? 'warn' : 'ok');

    // Wi-Fi rooms
    const wRooms = s.wifiRooms || [];
    document.getElementById('wifiRoomsBox').innerHTML = wRooms.length
      ? '<table><tr><th>Room</th><th>Clients</th><th>Soft-AP</th><th>Action</th></tr>' +
        wRooms.map((rm) => '<tr><td><code>' + esc(rm.sessionId) + '</code></td><td>' + rm.clients + '</td><td>' + (rm.hasSoftAP ? 'Yes' : 'No') + '</td><td><button class="sm danger" onclick="kickWifi(\'' + esc(rm.sessionId) + '\')">Close</button></td></tr>').join('') +
        '</table>'
      : '<div class="empty">No active Wi-Fi rooms.</div>';

    // Connected Wi-Fi devices
    const wDevs = s.wifiDevices || [];
    document.getElementById('wifiDevicesBox').innerHTML = wDevs.length
      ? '<table><tr><th>Device</th><th>Room</th><th>Move to Room</th></tr>' +
        wDevs.map((d) => '<tr><td><code>' + esc(d.id) + '</code><div style="color:#64748b;font-size:10px">' + esc(d.remoteAddr) + '</div></td><td><code>' + esc(d.sessionId) + '</code></td><td><div class="controls"><input id="mv-' + esc(d.id) + '" placeholder="room code" style="width:110px" /><button class="sm" onclick="moveDevice(\'' + esc(d.id) + '\',\'wifi\')">Move</button></div></td></tr>').join('') +
        '</table>'
      : '<div class="empty">No connected Wi-Fi devices.</div>';

    // DHCP leases (global + per-room)
    const leases = [...(s.globalLeases || [])];
    wRooms.forEach((rm) => (rm.leases || []).forEach((l) => leases.push({ ...l, room: rm.sessionId })));
    document.getElementById('leasesBox').innerHTML = leases.length
      ? '<table><tr><th>MAC</th><th>Assigned IP</th><th>Fwd Port</th><th></th></tr>' +
        leases.map((l) => '<tr><td><code>' + esc(l.mac) + '</code></td><td><code>' + esc(l.ip) + '</code></td><td>' + (l.fwdPort || '-') + '</td><td><button class="sm" onclick="resetDHCP(\'' + esc(l.mac) + '\')">Release</button></td></tr>').join('') +
        '</table>'
      : '<div class="empty">No active DHCP leases.</div>';

    // Bumble status
    const b = s.bumble || {};
    const verBadge = document.getElementById('bumbleVerBadge');
    if (b.installed) {
      verBadge.textContent = 'Bumble v' + (b.version || 'installed');
      verBadge.className = 'badge ok';
    } else {
      verBadge.textContent = 'Bumble not installed (pip install bumble)';
      verBadge.className = 'badge warn';
    }
    const adapters = b.adapters || [];
    document.getElementById('adaptersText').textContent = adapters.length ? adapters.join(', ') : 'None detected on /sys/class/bluetooth (use Virtual or usb:0)';

    const bleBadge = document.getElementById('bleBadge');
    if (b.managedRunning) {
      bleBadge.textContent = 'Managed (PID ' + b.pid + ')';
      bleBadge.className = 'badge ok';
    } else if (b.portListening) {
      bleBadge.textContent = 'External Controller (:9544)';
      bleBadge.className = 'badge ok';
    } else {
      bleBadge.textContent = 'Stopped (auto-starts on BLE connect)';
      bleBadge.className = 'badge off';
    }
    document.getElementById('bleMeta').textContent = b.lastError ? ('Error: ' + b.lastError) : (b.transport || '');

    window.__bleVirtualDevices = b.virtualDevices || [];
    const vDevs = window.__bleVirtualDevices;
    document.getElementById('bleVDevCount').textContent = String(vDevs.length);
    document.getElementById('bleVDevsBox').innerHTML = vDevs.length
      ? '<table><tr><th>Name</th><th>MAC</th><th>GATT Chars</th><th>Action</th></tr>' +
        vDevs.map((d, idx) => '<tr><td><strong>' + esc(d.name) + '</strong></td><td><code>' + esc(d.mac) + '</code></td><td>' + ((d.gattDb || []).length) + '</td><td><button class="sm danger" onclick="removeVirtualBLEDevice(' + idx + ')">Remove</button></td></tr>').join('') +
        '</table>'
      : '<div class="empty">No virtual BLE devices configured.</div>';

    // BLE rooms
    const bRooms = s.bleRooms || [];
    document.getElementById('bleRoomsBox').innerHTML = bRooms.length
      ? '<table><tr><th>BLE Room</th><th>Clients</th><th>Action</th></tr>' +
        bRooms.map((rm) => '<tr><td><code>' + esc(rm.sessionId) + '</code></td><td>' + rm.clients + '</td><td><button class="sm danger" onclick="kickBLE(\'' + esc(rm.sessionId) + '\')">Close</button></td></tr>').join('') +
        '</table>'
      : '<div class="empty">No active BLE rooms.</div>';

    // Connected BLE devices
    const bDevs = s.bleDevices || [];
    document.getElementById('bleDevicesBox').innerHTML = bDevs.length
      ? '<table><tr><th>Device</th><th>Room</th><th>Move to Room</th></tr>' +
        bDevs.map((d) => '<tr><td><code>' + esc(d.id) + '</code><div style="color:#64748b;font-size:10px">' + esc(d.remoteAddr) + '</div></td><td><code>' + esc(d.sessionId) + '</code></td><td><div class="controls"><input id="mv-' + esc(d.id) + '" placeholder="room code" style="width:110px" /><button class="sm" onclick="moveDevice(\'' + esc(d.id) + '\',\'ble\')">Move</button></div></td></tr>').join('') +
        '</table>'
      : '<div class="empty">No connected BLE devices.</div>';

    const wLogs = (s.wifiLogs || []);
    document.getElementById('wifiLogs').textContent = wLogs.length ? wLogs.join('\n') : 'No Wi-Fi / gateway events yet.';

    const logs = (b.logs || []);
    document.getElementById('logs').textContent = logs.length ? logs.join('\n') : 'No Bumble logs yet.';
  } catch (e) {
    document.getElementById('gwBadge').textContent = 'Disconnected';
    document.getElementById('gwBadge').className = 'badge warn';
  }
}
async function startBumble() {
  const transport = document.getElementById('customTransport').value.trim();
  const name = document.getElementById('bleName').value.trim();
  const service = document.getElementById('bleService').value.trim();
  const ch = document.getElementById('bleChar').value.trim();
  const value = document.getElementById('bleValue').value.trim();
  await fetch('/api/ble/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ transport, name, service, char: ch, value }) });
  refresh();
}
function utf8Hex(str) {
  return Array.from(new TextEncoder().encode(str || '')).map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase() || '00';
}
async function addVirtualBLEDevice() {
  const list = [...(window.__bleVirtualDevices || [])];
  const name = document.getElementById('bleName').value.trim() || ('BLE-Sensor-' + (list.length + 1));
  const mac = document.getElementById('bleMac').value.trim() || ('11:22:33:44:55:' + (list.length + 10).toString(16).padStart(2, '0').toUpperCase());
  const service = document.getElementById('bleService').value.trim() || '181A';
  const uuid = document.getElementById('bleChar').value.trim() || '2A6E';
  const val = document.getElementById('bleValue').value.trim() || 'Hello';
  list.push({ id: 'vdev-' + Date.now(), name, mac, rssi: -55, gattDb: [{ handle: 17, service, uuid, props: 26, value: utf8Hex(val) }] });
  await fetch('/api/ble/devices', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ bleVirtualDevices: list }) });
  refresh();
}
async function removeVirtualBLEDevice(idx) {
  const list = (window.__bleVirtualDevices || []).filter((_, i) => i !== idx);
  await fetch('/api/ble/devices', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ bleVirtualDevices: list }) });
  refresh();
}
function exportBLEConfig() {
  const cfg = {
    schema: 'openhw-ble-network-v1',
    bleVirtualDevices: window.__bleVirtualDevices || [],
  };
  const blob = new Blob([JSON.stringify(cfg, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'ble-network-gateway.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function importBLEConfig(ev) {
  const file = ev.target.files && ev.target.files[0];
  if (!file) return;
  const r = new FileReader();
  r.onload = async (e) => {
    try {
      const cfg = JSON.parse(String((e.target && e.target.result) || '{}'));
      const devs = Array.isArray(cfg.bleVirtualDevices) ? cfg.bleVirtualDevices : [];
      const fallbackGatt = Array.isArray(cfg.gattDb) ? cfg.gattDb : [];
      const normalized = devs.map((d, i) => ({
        id: d.id || ('vdev-' + i),
        name: d.name || ('BLE-Sensor-' + (i + 1)),
        mac: d.mac || '11:22:33:44:55:66',
        rssi: Number(d.rssi || -55),
        gattDb: Array.isArray(d.gattDb) ? d.gattDb : fallbackGatt,
      }));
      await fetch('/api/ble/devices', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ bleVirtualDevices: normalized }) });
      refresh();
    } catch (err) {
      alert('Invalid BLE config JSON: ' + err);
    } finally {
      ev.target.value = '';
    }
  };
  r.readAsText(file);
}
async function stopBumble() { await fetch('/api/ble/stop', { method: 'POST' }); refresh(); }
async function probeBumble() { await fetch('/api/ble/probe', { method: 'POST' }); refresh(); }
async function refreshOSBLE() {
  try {
    const r = await fetch('/api/os-ble/status');
    if (!r.ok) return;
    const s = await r.json();
    const meta = document.getElementById('osBleMeta');
    if (meta) {
      meta.textContent = 'bleak=' + (s.bleak ? 'ok' : 'missing') + ' | bless=' + (s.bless ? 'ok' : 'missing') + (s.advertising ? ' | ADVERTISING: ' + s.advName : '') + (s.lastError ? ' | Err: ' + s.lastError : '');
    }
    const box = document.getElementById('osBleDevsBox');
    if (box && Array.isArray(s.devices) && s.devices.length) {
      box.className = '';
      box.innerHTML = '<table><tr><th>Name</th><th>Address / UUID</th><th>RSSI</th><th>Services</th></tr>' +
        s.devices.map((d) => '<tr><td><strong>' + esc(d.name) + '</strong></td><td><code>' + esc(d.address) + '</code></td><td>' + d.rssi + ' dBm</td><td><code>' + esc((d.serviceUuids || []).join(', ') || '-') + '</code></td></tr>').join('') +
        '</table>';
    }
  } catch (e) {}
}
async function scanOSBLE() {
  const box = document.getElementById('osBleDevsBox');
  if (box) box.textContent = 'Scanning nearby real BLE devices (4s)...';
  await fetch('/api/os-ble/scan', { method: 'POST' });
  refreshOSBLE();
}
async function syncOSBLEVirtual() {
  await fetch('/api/os-ble/sync-virtual', { method: 'POST' });
  refresh();
}
async function startOSAdv() {
  await fetch('/api/os-ble/advertise/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: document.getElementById('osAdvName').value,
      service: document.getElementById('osAdvSvc').value,
      char: document.getElementById('osAdvChar').value,
      hex: document.getElementById('osAdvHex').value,
    }),
  });
  refreshOSBLE();
}
async function stopOSAdv() { await fetch('/api/os-ble/advertise/stop', { method: 'POST' }); refreshOSBLE(); }
setInterval(refreshOSBLE, 3000);
refreshOSBLE();
async function toggleBridge() { await fetch('/api/bridge/toggle', { method: 'POST' }); refresh(); }
async function kickWifi(sessionId) { await fetch('/api/wifi/kick', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId }) }); refresh(); }
async function kickBLE(sessionId) { await fetch('/api/ble/kick', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId }) }); refresh(); }
async function resetDHCP(mac) { await fetch('/api/wifi/dhcp/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mac }) }); refresh(); }
async function moveDevice(clientId, kind) {
  const inp = document.getElementById('mv-' + clientId);
  const targetRoom = inp ? inp.value.trim() : '';
  if (!targetRoom) return;
  await fetch('/api/device/move', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clientId, kind, targetRoom }) });
  refresh();
}
async function assignDHCP() {
  const mac = document.getElementById('pinMac').value.trim();
  const ip = document.getElementById('pinIp').value.trim();
  if (!mac || !ip) return;
  await fetch('/api/wifi/dhcp/assign', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mac, ip }) });
  refresh();
}
async function clearLogs(target) {
  await fetch('/api/logs/clear', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ target }) });
  refresh();
}
function downloadLogs(target) {
  const el = document.getElementById(target === 'wifi' ? 'wifiLogs' : 'logs');
  const text = (el && el.textContent) || '';
  const blob = new Blob([text + '\n'], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'openhw-' + target + '-gateway.log';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
refresh();
setInterval(refresh, 1500);
</script>
</body>
</html>`
