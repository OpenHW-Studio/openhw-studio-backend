package main

import (
	"encoding/binary"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"

	"github.com/gorilla/websocket"
)

// public_guard.go — Server-side protections when GATEWAY_MODE=public.
// Kept separate from the core unified gateway files so core updates can be
// synced cleanly with minimal 1-line hooks.

var (
	publicIPMu     sync.Mutex
	publicIPCounts = make(map[string]int)

	publicBlockedCIDRs []*net.IPNet
	publicRoomNet      *net.IPNet
)

func init() {
	cidrs := []string{
		"0.0.0.0/8",       // Unspecified / current network
		"10.0.0.0/8",      // RFC1918 private
		"100.64.0.0/10",   // CGNAT
		"127.0.0.0/8",     // Loopback
		"169.254.0.0/16",  // Link-local & cloud metadata (169.254.169.254)
		"172.16.0.0/12",   // RFC1918 private & Docker bridge networks
		"192.168.0.0/16",  // RFC1918 private
		"::1/128",         // IPv6 loopback
		"::/128",          // IPv6 unspecified
		"fc00::/7",        // IPv6 unique local
		"fe80::/10",       // IPv6 link-local
	}
	for _, s := range cidrs {
		if _, n, err := net.ParseCIDR(s); err == nil {
			publicBlockedCIDRs = append(publicBlockedCIDRs, n)
		}
	}
	_, publicRoomNet, _ = net.ParseCIDR("192.168.4.0/24")
}

func envInt(name string, def int) int {
	if v := strings.TrimSpace(os.Getenv(name)); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			return n
		}
	}
	return def
}

// checkPublicOrigin restricts WebSocket origins in public mode using
// ALLOWED_ORIGINS / FRONTEND_URL (or same-host when neither is set).
func checkPublicOrigin(r *http.Request) bool {
	if !isPublicMode() {
		// Local mode binds loopback, but a browser WebSocket is not
		// subject to CORS: any website could dial the gateway and inject
		// frames into a room (or, in bridge mode, toward the host LAN).
		// Require an absent Origin (non-browser local client) or a
		// loopback Origin (the local simulator/dev pages).
		origin := strings.TrimSpace(r.Header.Get("Origin"))
		if origin == "" {
			return true
		}
		u, err := url.Parse(origin)
		if err != nil || u.Host == "" {
			return false
		}
		host := u.Hostname()
		return strings.EqualFold(host, "localhost") || host == "127.0.0.1" || host == "::1"
	}
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" {
		return false
	}

	raw := strings.TrimSpace(os.Getenv("ALLOWED_ORIGINS"))
	if fu := strings.TrimSpace(os.Getenv("FRONTEND_URL")); fu != "" {
		if raw != "" {
			raw += "," + fu
		} else {
			raw = fu
		}
	}
	if raw == "" {
		return strings.EqualFold(u.Host, r.Host)
	}
	for _, entry := range strings.Split(raw, ",") {
		entry = strings.TrimSpace(entry)
		if entry == "" {
			continue
		}
		if entry == "*" {
			return true
		}
		if eu, err := url.Parse(entry); err == nil && eu.Host != "" {
			if strings.EqualFold(eu.Scheme, u.Scheme) && strings.EqualFold(eu.Host, u.Host) {
				return true
			}
		} else if strings.EqualFold(entry, u.Host) {
			return true
		}
	}
	return false
}

func clientRemoteIP(r *http.Request) string {
	if xff := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); xff != "" {
		if idx := strings.IndexByte(xff, ','); idx >= 0 {
			xff = xff[:idx]
		}
		if ip := strings.TrimSpace(xff); ip != "" {
			return ip
		}
	}
	if xri := strings.TrimSpace(r.Header.Get("X-Real-IP")); xri != "" {
		return xri
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

// publicAcquireWS enforces room, per-room client, and per-IP connection caps
// in public mode. Call the returned release func when the WS client exits.
func publicAcquireWS(r *http.Request, existingRoom *Room, roomCount int) (func(), int, string) {
	if !isPublicMode() {
		return func() {}, 0, ""
	}
	maxRooms := envInt("PUBLIC_MAX_ROOMS", 200)
	if existingRoom == nil && roomCount >= maxRooms {
		return nil, http.StatusServiceUnavailable, "Gateway room capacity reached"
	}
	if existingRoom != nil {
		maxClients := envInt("PUBLIC_MAX_CLIENTS_PER_ROOM", 16)
		existingRoom.Lock()
		n := len(existingRoom.Clients)
		existingRoom.Unlock()
		if n >= maxClients {
			return nil, http.StatusTooManyRequests, "Room client limit reached"
		}
	}
	ip := clientRemoteIP(r)
	maxPerIP := envInt("PUBLIC_MAX_CONNS_PER_IP", 20)
	publicIPMu.Lock()
	if publicIPCounts[ip] >= maxPerIP {
		publicIPMu.Unlock()
		return nil, http.StatusTooManyRequests, "Too many active connections from this IP"
	}
	publicIPCounts[ip]++
	publicIPMu.Unlock()

	var once sync.Once
	release := func() {
		once.Do(func() {
			publicIPMu.Lock()
			if publicIPCounts[ip] <= 1 {
				delete(publicIPCounts, ip)
			} else {
				publicIPCounts[ip]--
			}
			publicIPMu.Unlock()
		})
	}
	return release, 0, ""
}

// configurePublicWSConn bounds inbound WebSocket frame size in public mode.
func configurePublicWSConn(conn *websocket.Conn) {
	if isPublicMode() && conn != nil {
		conn.SetReadLimit(65536) // 64 KB max Ethernet/control frame
	}
}

// isPublicBlockedIP returns true if ip is a private, loopback, link-local,
// metadata, or otherwise internal IP that public mode must not dial/route to.
func isPublicBlockedIP(ip net.IP) bool {
	if !isPublicMode() || ip == nil {
		return false
	}
	for _, n := range publicBlockedCIDRs {
		if n.Contains(ip) {
			return true
		}
	}
	return false
}

// publicAllowEthFrame drops outbound IPv4 packets from simulated guests in
// public mode when they target internal/private/loopback/metadata IPs
// (allowing intra-room 192.168.4.0/24, broadcast, and multicast).
func publicAllowEthFrame(frame []byte) bool {
	if !isPublicMode() || len(frame) < 14 {
		return true
	}
	ethType := binary.BigEndian.Uint16(frame[12:14])
	if ethType != 0x0800 || len(frame) < 34 {
		return true
	}
	dst := net.IP(frame[30:34])
	if dst.IsMulticast() || dst.Equal(net.IPv4bcast) || (publicRoomNet != nil && publicRoomNet.Contains(dst)) {
		return true
	}
	return !isPublicBlockedIP(dst)
}

