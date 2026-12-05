package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
)

type OSBLEDevice struct {
	Address      string   `json:"address"`
	Name         string   `json:"name"`
	RSSI         int      `json:"rssi"`
	ServiceUUIDs []string `json:"serviceUuids"`
}

type OSBLEStatus struct {
	Available   bool          `json:"available"`
	Bleak       bool          `json:"bleak"`
	Bless       bool          `json:"bless"`
	Advertising bool          `json:"advertising"`
	AdvName     string        `json:"advName"`
	Devices     []OSBLEDevice `json:"devices"`
	LastError   string        `json:"lastError"`
	Logs        []string      `json:"logs"`
}

var osBLEMgr = &osBLEManager{}

type osBLEManager struct {
	mu          sync.Mutex
	advCmd      *exec.Cmd
	advName     string
	probed      bool
	bleak       bool
	bless       bool
	devices     []OSBLEDevice
	lastError   string
	logs        []string
}

func findPythonBinary() string {
	for _, name := range []string{"python3", "python"} {
		if p, err := exec.LookPath(name); err == nil {
			return p
		}
	}
	return ""
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func findOSBLEBridge() string {
	candidates := []string{"os_ble_bridge.py"}
	if exe, err := os.Executable(); err == nil {
		candidates = append([]string{filepath.Join(filepath.Dir(exe), "os_ble_bridge.py")}, candidates...)
	}
	for _, p := range candidates {
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			if abs, err := filepath.Abs(p); err == nil {
				return abs
			}
			return p
		}
	}
	return ""
}

func (m *osBLEManager) appendLog(line string) {
	line = strings.TrimRight(line, "\r\n")
	if line == "" {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.logs = append(m.logs, line)
	if len(m.logs) > 50 {
		m.logs = m.logs[len(m.logs)-50:]
	}
}

func (m *osBLEManager) probeLocked(script string) {
	if m.probed || script == "" {
		return
	}
	m.probed = true
	py := findPythonBinary()
	if py == "" {
		m.lastError = "python3 not found"
		return
	}
	out, err := exec.Command(py, script, "check").Output()
	if err != nil {
		return
	}
	var res struct {
		Bleak bool `json:"bleak"`
		Bless bool `json:"bless"`
	}
	if json.Unmarshal(out, &res) == nil {
		m.bleak = res.Bleak
		m.bless = res.Bless
	}
}

func (m *osBLEManager) status() OSBLEStatus {
	script := findOSBLEBridge()
	m.mu.Lock()
	defer m.mu.Unlock()
	m.probeLocked(script)
	return OSBLEStatus{
		Available:   script != "",
		Bleak:       m.bleak,
		Bless:       m.bless,
		Advertising: m.advCmd != nil && m.advCmd.Process != nil,
		AdvName:     m.advName,
		Devices:     append([]OSBLEDevice(nil), m.devices...),
		LastError:   m.lastError,
		Logs:        append([]string(nil), m.logs...),
	}
}

func (m *osBLEManager) runJSONCmd(args ...string) ([]byte, error) {
	script := findOSBLEBridge()
	if script == "" {
		return nil, fmt.Errorf("os_ble_bridge.py not found")
	}
	py := findPythonBinary()
	if py == "" {
		return nil, fmt.Errorf("python3 not found")
	}
	cmdArgs := append([]string{script}, args...)
	out, err := exec.Command(py, cmdArgs...).CombinedOutput()
	if err != nil {
		m.mu.Lock()
		m.lastError = strings.TrimSpace(string(out))
		if m.lastError == "" {
			m.lastError = err.Error()
		}
		m.mu.Unlock()
		return out, fmt.Errorf("%s", m.lastError)
	}
	return out, nil
}

func (m *osBLEManager) startAdvertise(name, serviceUUID, charUUID, valueHex string) error {
	script := findOSBLEBridge()
	if script == "" {
		return fmt.Errorf("os_ble_bridge.py not found")
	}
	py := findPythonBinary()
	if py == "" {
		return fmt.Errorf("python3 not found")
	}
	m.mu.Lock()
	if m.advCmd != nil && m.advCmd.Process != nil {
		_ = m.advCmd.Process.Kill()
		m.advCmd = nil
	}
	cmd := exec.Command(py, "-u", script, "advertise",
		"--name", name, "--service", serviceUUID, "--char", charUUID, "--hex", valueHex)
	stdout, _ := cmd.StdoutPipe()
	stderr, _ := cmd.StderrPipe()
	if err := cmd.Start(); err != nil {
		m.lastError = err.Error()
		m.mu.Unlock()
		return err
	}
	m.advCmd = cmd
	m.advName = name
	m.lastError = ""
	m.mu.Unlock()

	pipeRead := func(r io.Reader) {
		if r == nil {
			return
		}
		sc := bufio.NewScanner(r)
		for sc.Scan() {
			m.appendLog(sc.Text())
		}
	}
	go pipeRead(stdout)
	go pipeRead(stderr)
	go func(c *exec.Cmd) {
		err := c.Wait()
		m.mu.Lock()
		if m.advCmd == c {
			m.advCmd = nil
		}
		if err != nil {
			m.lastError = err.Error()
		}
		m.mu.Unlock()
	}(cmd)
	return nil
}

func (m *osBLEManager) stopAdvertise() {
	m.mu.Lock()
	cmd := m.advCmd
	m.advCmd = nil
	m.mu.Unlock()
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
}

func handleOSBLECLI(args []string) {
	if len(args) == 0 {
		fmt.Println("Usage: os-ble status|scan|adv [name] [svc] [char] [hex]|stop")
		return
	}
	switch args[0] {
	case "status":
		st := osBLEMgr.status()
		fmt.Printf("[OS-BLE] bleak=%v bless=%v advertising=%v advName=%q devices=%d\n",
			st.Bleak, st.Bless, st.Advertising, st.AdvName, len(st.Devices))
	case "scan":
		fmt.Println("[OS-BLE] Scanning real nearby BLE devices (4s)...")
		out, err := osBLEMgr.runJSONCmd("scan", "--timeout", "4")
		if err != nil {
			fmt.Printf("[OS-BLE] Scan error: %v\n", err)
			return
		}
		fmt.Println(string(out))
	case "adv":
		name, svc, ch, hexVal := "OpenHW-BLE", "181A", "2A6E", "32352E3443"
		if len(args) > 1 && args[1] != "" {
			name = args[1]
		}
		if len(args) > 2 && args[2] != "" {
			svc = args[2]
		}
		if len(args) > 3 && args[3] != "" {
			ch = args[3]
		}
		if len(args) > 4 && args[4] != "" {
			hexVal = args[4]
		}
		if err := osBLEMgr.startAdvertise(name, svc, ch, hexVal); err != nil {
			fmt.Printf("[OS-BLE] Advertise error: %v\n", err)
			return
		}
		fmt.Printf("[OS-BLE] Advertising '%s' (svc=%s char=%s)\n", name, svc, ch)
	case "stop":
		osBLEMgr.stopAdvertise()
		fmt.Println("[OS-BLE] Stopped advertising")
	case "sync":
		n := syncOSBLEToVirtual()
		fmt.Printf("[OS-BLE] Synced %d real BLE device(s) into gateway virtualDevices\n", n)
	default:
		fmt.Println("Usage: os-ble status|scan|adv [name] [svc] [char] [hex]|stop|sync")
	}
}

func syncOSBLEToVirtual() int {
	osBLEMgr.mu.Lock()
	devs := append([]OSBLEDevice(nil), osBLEMgr.devices...)
	osBLEMgr.mu.Unlock()

	if len(devs) == 0 {
		return 0
	}

	bumbleMgr.mu.Lock()
	existing := make(map[string]bool, len(bumbleMgr.virtualDevices))
	for _, v := range bumbleMgr.virtualDevices {
		existing[strings.ToLower(strings.TrimSpace(v.MAC))] = true
	}
	added := 0
	for i, d := range devs {
		mac := strings.TrimSpace(d.Address)
		if mac == "" || existing[strings.ToLower(mac)] {
			continue
		}
		existing[strings.ToLower(mac)] = true
		svc := "181A"
		if len(d.ServiceUUIDs) > 0 && d.ServiceUUIDs[0] != "" {
			svc = d.ServiceUUIDs[0]
		}
		name := d.Name
		if name == "" {
			name = "Real-BLE-" + mac
		}
		bumbleMgr.virtualDevices = append(bumbleMgr.virtualDevices, BLEVirtualDevice{
			ID:   fmt.Sprintf("osble-%d", i+1),
			Name: name,
			MAC:  mac,
			RSSI: d.RSSI,
			GattDB: []BLEGattEntry{
				{Handle: 17, Service: svc, UUID: "2A6E", Props: 26, Value: "32352E3443"},
			},
		})
		added++
	}
	bumbleMgr.mu.Unlock()
	return added
}

func handleOSBLESyncVirtualAPI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "POST required"})
		return
	}
	added := syncOSBLEToVirtual()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "added": added, "totalVirtualDevices": len(bumbleMgr.virtualDevices)})
}

func handleOSBLEStatusAPI(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, osBLEMgr.status())
}

func handleOSBLEScanAPI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "POST required"})
		return
	}
	out, err := osBLEMgr.runJSONCmd("scan", "--timeout", "4")
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	var parsed struct {
		OK      bool          `json:"ok"`
		Devices []OSBLEDevice `json:"devices"`
		Error   string        `json:"error"`
	}
	if err := json.Unmarshal(out, &parsed); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	osBLEMgr.mu.Lock()
	osBLEMgr.devices = parsed.Devices
	osBLEMgr.lastError = parsed.Error
	osBLEMgr.mu.Unlock()
	writeJSON(w, http.StatusOK, parsed)
}

func handleOSBLEReadAPI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "POST required"})
		return
	}
	var body struct {
		Address string `json:"address"`
		Char    string `json:"char"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	if strings.TrimSpace(body.Address) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "address required"})
		return
	}
	out, err := osBLEMgr.runJSONCmd("read", "--address", body.Address, "--char", body.Char)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = w.Write(out)
}

func handleOSBLEWriteAPI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "POST required"})
		return
	}
	var body struct {
		Address string `json:"address"`
		Char    string `json:"char"`
		Hex     string `json:"hex"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	if strings.TrimSpace(body.Address) == "" || strings.TrimSpace(body.Char) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "address and char required"})
		return
	}
	out, err := osBLEMgr.runJSONCmd("write", "--address", body.Address, "--char", body.Char, "--hex", body.Hex)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = w.Write(out)
}

func handleOSBLEAdvStartAPI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "POST required"})
		return
	}
	var body struct {
		Name    string `json:"name"`
		Service string `json:"service"`
		Char    string `json:"char"`
		Hex     string `json:"hex"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	if body.Name == "" {
		body.Name = "OpenHW-BLE"
	}
	if body.Service == "" {
		body.Service = "181A"
	}
	if body.Char == "" {
		body.Char = "2A6E"
	}
	if body.Hex == "" {
		body.Hex = "32352E3443"
	}
	if err := osBLEMgr.startAdvertise(body.Name, body.Service, body.Char, body.Hex); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "status": osBLEMgr.status()})
}

func handleOSBLEAdvStopAPI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "POST required"})
		return
	}
	osBLEMgr.stopAdvertise()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "status": osBLEMgr.status()})
}
