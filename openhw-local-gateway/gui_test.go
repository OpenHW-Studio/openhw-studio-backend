package main

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gorilla/websocket"
)

func TestGUIDashboardAndStatusAPI(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/gui", nil)
	rr := httptest.NewRecorder()
	handleGUIDashboard(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("expected 200 from /gui, got %d", rr.Code)
	}
	if !strings.Contains(rr.Body.String(), "OpenHW Unified Gateway") {
		t.Fatalf("expected dashboard HTML title, got %q", rr.Body.String())
	}

	sReq := httptest.NewRequest(http.MethodGet, "/api/status", nil)
	sRR := httptest.NewRecorder()
	handleStatusAPI(sRR, sReq)
	if sRR.Code != http.StatusOK {
		t.Fatalf("expected 200 from /api/status, got %d", sRR.Code)
	}
	var st GatewayStatusResponse
	if err := json.Unmarshal(sRR.Body.Bytes(), &st); err != nil {
		t.Fatalf("invalid status json: %v", err)
	}
	if st.Port == "" {
		t.Fatalf("expected non-empty port in status response")
	}
}

func TestBridgeToggleAndPublicModeBlock(t *testing.T) {
	bridgeMutex.Lock()
	orig := bridgeEnabled
	bridgeMutex.Unlock()
	defer func() {
		bridgeMutex.Lock()
		bridgeEnabled = orig
		bridgeMutex.Unlock()
	}()

	tReq := httptest.NewRequest(http.MethodPost, "/api/bridge/toggle", nil)
	tRR := httptest.NewRecorder()
	handleBridgeToggleAPI(tRR, tReq)
	if tRR.Code != http.StatusOK {
		t.Fatalf("expected 200 from /api/bridge/toggle, got %d", tRR.Code)
	}
	var st GatewayStatusResponse
	if err := json.Unmarshal(tRR.Body.Bytes(), &st); err != nil {
		t.Fatalf("invalid toggle json: %v", err)
	}
	if st.BridgeEnabled == orig {
		t.Fatalf("expected bridgeEnabled to toggle from %v", orig)
	}

	t.Setenv("GATEWAY_MODE", "public")
	for _, fn := range []http.HandlerFunc{handleBLEStartAPI, handleBLEStopAPI, handleBridgeToggleAPI} {
		req := httptest.NewRequest(http.MethodPost, "/api/ble/start", nil)
		rr := httptest.NewRecorder()
		fn(rr, req)
		if rr.Code != http.StatusForbidden {
			t.Fatalf("expected 403 in public mode, got %d", rr.Code)
		}
	}
}

func TestDynamicPortFallback(t *testing.T) {
	occupied, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer occupied.Close()
	_, busyPort, _ := net.SplitHostPort(occupied.Addr().String())

	ln, err := listenLocalWithFallback(busyPort)
	if err != nil {
		t.Fatalf("listenLocalWithFallback failed: %v", err)
	}
	defer ln.Close()
	_, gotPort, _ := net.SplitHostPort(ln.Addr().String())
	if gotPort == "" || gotPort == busyPort {
		t.Fatalf("expected fallback port different from %s, got %s", busyPort, gotPort)
	}
}

func TestDeviceMoveAndSetRoom(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/ble-gateway", handleBLEGateway)
	mux.HandleFunc("/api/device/move", handleDeviceMoveAPI)
	mux.HandleFunc("/api/status", handleStatusAPI)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/ble-gateway?sessionId=orig-room"
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer conn.Close()

	// Find connected BLE device ID via /api/status
	sResp, err := http.Get(srv.URL + "/api/status")
	if err != nil {
		t.Fatalf("get status: %v", err)
	}
	defer sResp.Body.Close()
	var st GatewayStatusResponse
	if err := json.NewDecoder(sResp.Body).Decode(&st); err != nil {
		t.Fatalf("decode status: %v", err)
	}
	if len(st.BLEDevices) == 0 {
		t.Fatalf("expected at least 1 connected BLE device")
	}
	cid := st.BLEDevices[0].ID

	moveBody := strings.NewReader(`{"clientId":"` + cid + `","kind":"ble","targetRoom":"new-room-99"}`)
	mResp, err := http.Post(srv.URL+"/api/device/move", "application/json", moveBody)
	if err != nil {
		t.Fatalf("post move: %v", err)
	}
	mResp.Body.Close()
	if mResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from move, got %d", mResp.StatusCode)
	}

	msgType, msg, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("read SET_ROOM: %v", err)
	}
	if msgType != websocket.TextMessage || string(msg) != "SET_ROOM:new-room-99" {
		t.Fatalf("expected SET_ROOM:new-room-99, got %d %q", msgType, string(msg))
	}
}

