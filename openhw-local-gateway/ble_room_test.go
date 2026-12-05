package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestBLERoomBroadcast(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(handleBLEGateway))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/ble-gateway?sessionId=testroom1"
	c1, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial c1: %v", err)
	}
	defer c1.Close()

	c2, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial c2: %v", err)
	}
	defer c2.Close()

	payload := []byte{0x04, 0x3e, 0x05, 0x02, 0x01, 0x00, 0x00, 0x01}
	if err := c1.WriteMessage(websocket.BinaryMessage, payload); err != nil {
		t.Fatalf("write c1: %v", err)
	}

	_ = c2.SetReadDeadline(time.Now().Add(2 * time.Second))
	mt, got, err := c2.ReadMessage()
	if err != nil {
		t.Fatalf("read c2: %v", err)
	}
	if mt != websocket.BinaryMessage || string(got) != string(payload) {
		t.Fatalf("unexpected broadcast: mt=%d got=%x want=%x", mt, got, payload)
	}
}

