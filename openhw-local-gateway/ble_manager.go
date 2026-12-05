package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

type BLEGattEntry struct {
	Handle  int    `json:"handle,omitempty"`
	Service string `json:"service,omitempty"`
	UUID    any    `json:"uuid"`
	Props   any    `json:"props"`
	Value   string `json:"value"`
}

type BLEVirtualDevice struct {
	ID     string         `json:"id,omitempty"`
	Name   string         `json:"name"`
	MAC    string         `json:"mac"`
	RSSI   int            `json:"rssi,omitempty"`
	GattDB []BLEGattEntry `json:"gattDb,omitempty"`
}

type BumbleStatus struct {
	ManagedRunning bool               `json:"managedRunning"`
	PID            int                `json:"pid"`
	Transport      string             `json:"transport"`
	PortListening  bool               `json:"portListening"`
	ScriptPath     string             `json:"scriptPath"`
	Version        string             `json:"version"`
	Installed      bool               `json:"installed"`
	Adapters       []string           `json:"adapters"`
	DeviceName     string             `json:"deviceName"`
	VirtualDevices []BLEVirtualDevice `json:"virtualDevices"`
	LastError      string             `json:"lastError"`
	Logs           []string           `json:"logs"`
}

var defaultBLEDevices = []BLEVirtualDevice{
	{
		ID:   "vdev-default-1",
		Name: "BLE-Sensor-1",
		MAC:  "11:22:33:44:55:66",
		RSSI: -55,
		GattDB: []BLEGattEntry{
			{Handle: 17, Service: "181A", UUID: "2A6E", Props: 26, Value: "32352E3443"},
		},
	},
}

var bumbleMgr = &bleManager{
	transport:      "tcp-server:127.0.0.1:9544",
	deviceName:     "BLE-Sensor-1",
	virtualDevices: append([]BLEVirtualDevice(nil), defaultBLEDevices...),
}

type bleManager struct {
	mu             sync.Mutex
	cmd            *exec.Cmd
	transport      string
	deviceName     string
	version        string
	installed      bool
	probed         bool
	lastError      string
	stoppedBy      bool
	configFile     string
	virtualDevices []BLEVirtualDevice
	logs           []string
}

func findVirtualBLECLI() string {
	candidates := []string{"virtual_ble_cli.py"}
	if exe, err := os.Executable(); err == nil {
		candidates = append([]string{filepath.Join(filepath.Dir(exe), "virtual_ble_cli.py")}, candidates...)
	}
	for _, p := range candidates {
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			abs, err := filepath.Abs(p)
			if err == nil {
				return abs
			}
			return p
		}
	}
	return ""
}

func isBumblePortListening() bool {
	conn, err := net.DialTimeout("tcp", "127.0.0.1:9544", 200*time.Millisecond)
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

func (m *bleManager) appendLog(line string) {
	line = strings.TrimRight(line, "\r\n")
	if line == "" {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.logs = append(m.logs, line)
	if len(m.logs) > 60 {
		m.logs = m.logs[len(m.logs)-60:]
	}
}

func (m *bleManager) clearLogs() {
	m.mu.Lock()
	m.logs = nil
	m.mu.Unlock()
}

func (m *bleManager) streamPipe(r io.Reader) {
	sc := bufio.NewScanner(r)
	for sc.Scan() {
		line := sc.Text()
		fmt.Printf("[Bumble] %s\n", line)
		m.appendLog(line)
	}
}

func detectHostAdapters() []string {
	matches, err := filepath.Glob("/sys/class/bluetooth/hci*")
	if err != nil || len(matches) == 0 {
		return []string{}
	}
	out := make([]string, 0, len(matches))
	for _, m := range matches {
		base := filepath.Base(m)
		idx := strings.TrimPrefix(base, "hci")
		out = append(out, "hci-socket:"+idx)
	}
	return out
}

func (m *bleManager) probeBumble() {
	pythonBin := "python3"
	if _, err := exec.LookPath(pythonBin); err != nil {
		pythonBin = "python"
	}
	out, err := exec.Command(pythonBin, "-c", "import importlib.metadata; print(importlib.metadata.version('bumble'))").Output()
	m.mu.Lock()
	defer m.mu.Unlock()
	m.probed = true
	if err != nil {
		// Fallback to bumble.__version__ if metadata is unavailable
		out2, err2 := exec.Command(pythonBin, "-c", "import bumble; print(getattr(bumble, '__version__', 'installed'))").Output()
		if err2 != nil {
			m.installed = false
			m.version = ""
			return
		}
		m.installed = true
		m.version = strings.TrimSpace(string(out2))
		return
	}
	m.installed = true
	m.version = strings.TrimSpace(string(out))
}

func (m *bleManager) setVirtualDevices(devs []BLEVirtualDevice) {
	m.mu.Lock()
	if len(devs) == 0 {
		m.virtualDevices = nil
	} else {
		m.virtualDevices = append([]BLEVirtualDevice(nil), devs...)
	}
	m.mu.Unlock()
}

func (m *bleManager) getVirtualDevices() []BLEVirtualDevice {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]BLEVirtualDevice, len(m.virtualDevices))
	copy(out, m.virtualDevices)
	return out
}

func (m *bleManager) startWithOptions(transport, name, mac, service, char, value string) error {
	m.mu.Lock()
	if m.cmd != nil && m.cmd.Process != nil {
		m.mu.Unlock()
		return nil
	}
	if transport == "" {
		transport = bumbleTransport()
	}
	if name == "" {
		name = "BLE-Sensor-1"
	}
	m.transport = transport
	m.deviceName = name
	m.stoppedBy = false
	script := findVirtualBLECLI()
	if script == "" {
		m.lastError = "virtual_ble_cli.py not found next to openhw-gw or in cwd"
		m.mu.Unlock()
		return fmt.Errorf("%s", m.lastError)
	}

	pythonBin := "python3"
	if _, err := exec.LookPath(pythonBin); err != nil {
		pythonBin = "python"
	}

	args := []string{script, "--transport", transport, "--name", name}
	if len(m.virtualDevices) > 0 {
		payload := map[string]any{
			"schema":            "openhw-ble-network-v1",
			"bleVirtualDevices": m.virtualDevices,
		}
		if raw, err := json.Marshal(payload); err == nil {
			if tf, err := os.CreateTemp("", "openhw-ble-cfg-*.json"); err == nil {
				_, _ = tf.Write(raw)
				_ = tf.Close()
				if m.configFile != "" {
					_ = os.Remove(m.configFile)
				}
				m.configFile = tf.Name()
				args = append(args, "--config", tf.Name())
			}
		}
	}
	if mac != "" {
		args = append(args, "--mac", mac)
	}
	if service != "" {
		args = append(args, "--service", service)
	}
	if char != "" {
		args = append(args, "--char", char)
	}
	if value != "" {
		args = append(args, "--value", value)
	}

	cmd := exec.Command(pythonBin, args...)
	stdout, _ := cmd.StdoutPipe()
	stderr, _ := cmd.StderrPipe()
	if err := cmd.Start(); err != nil {
		m.lastError = err.Error()
		m.mu.Unlock()
		return err
	}
	m.cmd = cmd
	m.lastError = ""
	m.mu.Unlock()

	m.appendLog(fmt.Sprintf("Started virtual_ble_cli.py (pid=%d, transport=%s, name=%s)", cmd.Process.Pid, transport, name))
	if stdout != nil {
		go m.streamPipe(stdout)
	}
	if stderr != nil {
		go m.streamPipe(stderr)
	}
	go func(c *exec.Cmd) {
		err := c.Wait()
		m.mu.Lock()
		wasManualStop := m.stoppedBy
		if m.cmd == c {
			m.cmd = nil
		}
		if err != nil && !wasManualStop {
			m.lastError = err.Error()
		}
		m.mu.Unlock()
		if !wasManualStop {
			m.appendLog(fmt.Sprintf("virtual_ble_cli.py exited (%v)", err))
		}
	}(cmd)

	return nil
}

func (m *bleManager) start(transport string) error {
	return m.startWithOptions(transport, "", "", "", "", "")
}

func (m *bleManager) stop() {
	m.mu.Lock()
	cmd := m.cmd
	m.cmd = nil
	m.stoppedBy = true
	m.lastError = ""
	m.mu.Unlock()
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
		m.appendLog("Stopped managed virtual_ble_cli.py")
	}
}

func (m *bleManager) ensureRunning() {
	if !isBLEAutospawn() || isBumblePortListening() {
		return
	}
	if err := m.start(bumbleTransport()); err != nil {
		fmt.Printf("[BLE Gateway] Bumble auto-spawn skipped: %v\n", err)
		return
	}
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		if isBumblePortListening() {
			return
		}
		time.Sleep(150 * time.Millisecond)
	}
}

func (m *bleManager) status() BumbleStatus {
	m.mu.Lock()
	probed := m.probed
	m.mu.Unlock()
	if !probed {
		m.probeBumble()
	}

	m.mu.Lock()
	pid := 0
	running := false
	if m.cmd != nil && m.cmd.Process != nil {
		pid = m.cmd.Process.Pid
		running = true
	}
	logsCopy := make([]string, len(m.logs))
	copy(logsCopy, m.logs)
	transport := m.transport
	deviceName := m.deviceName
	version := m.version
	installed := m.installed
	lastErr := m.lastError
	m.mu.Unlock()

	return BumbleStatus{
		ManagedRunning: running,
		PID:            pid,
		Transport:      transport,
		PortListening:  isBumblePortListening(),
		ScriptPath:     findVirtualBLECLI(),
		Version:        version,
		Installed:      installed,
		Adapters:       detectHostAdapters(),
		DeviceName:     deviceName,
		VirtualDevices: m.getVirtualDevices(),
		LastError:      lastErr,
		Logs:           logsCopy,
	}
}

func initBumbleCleanup() {
	ch := make(chan os.Signal, 2)
	signal.Notify(ch, os.Interrupt, syscall.SIGTERM)
	go func() {
		<-ch
		bumbleMgr.stop()
		os.Exit(0)
	}()
}

