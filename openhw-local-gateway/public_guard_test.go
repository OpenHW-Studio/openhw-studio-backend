package main

import (
	"encoding/binary"
	"net"
	"net/http"
	"testing"
)

func TestPublicBlockedIPAndEthFrame(t *testing.T) {
	t.Setenv("GATEWAY_MODE", "public")

	blocked := []string{"127.0.0.1", "169.254.169.254", "10.0.0.5", "172.18.0.3", "192.168.1.1", "::1", "fe80::1"}
	for _, s := range blocked {
		if !isPublicBlockedIP(net.ParseIP(s)) {
			t.Fatalf("expected %s to be blocked in public mode", s)
		}
	}
	if isPublicBlockedIP(net.ParseIP("8.8.8.8")) {
		t.Fatalf("expected 8.8.8.8 to be allowed")
	}

	makeIPv4Frame := func(dst string) []byte {
		f := make([]byte, 34)
		binary.BigEndian.PutUint16(f[12:14], 0x0800)
		copy(f[30:34], net.ParseIP(dst).To4())
		return f
	}
	if publicAllowEthFrame(makeIPv4Frame("169.254.169.254")) {
		t.Fatalf("expected metadata IP frame to be dropped")
	}
	if publicAllowEthFrame(makeIPv4Frame("172.17.0.2")) {
		t.Fatalf("expected Docker bridge IP frame to be dropped")
	}
	if !publicAllowEthFrame(makeIPv4Frame("192.168.4.1")) {
		t.Fatalf("expected room gateway 192.168.4.1 to be allowed")
	}
	if !publicAllowEthFrame(makeIPv4Frame("1.1.1.1")) {
		t.Fatalf("expected public IP 1.1.1.1 to be allowed")
	}
}

func TestCheckPublicOrigin(t *testing.T) {
	t.Setenv("GATEWAY_MODE", "public")
	t.Setenv("ALLOWED_ORIGINS", "https://openhw-studio.fossee.in")

	reqOK, _ := http.NewRequest("GET", "http://localhost:5099/api/network-gateway", nil)
	reqOK.Header.Set("Origin", "https://openhw-studio.fossee.in")
	if !checkPublicOrigin(reqOK) {
		t.Fatalf("expected allowed origin to pass")
	}

	reqBad, _ := http.NewRequest("GET", "http://localhost:5099/api/network-gateway", nil)
	reqBad.Header.Set("Origin", "https://evil.example.com")
	if checkPublicOrigin(reqBad) {
		t.Fatalf("expected untrusted origin to be rejected")
	}
}

