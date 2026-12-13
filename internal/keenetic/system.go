package keenetic

import (
	"encoding/json"
	"fmt"
	"net/url"
	"strconv"
	"strings"
)

// flexInt64 unmarshals either a JSON number (123) or a quoted numeric string ("123"),
// because Keenetic RCI mixes both depending on firmware version.
type flexInt64 int64

func (f *flexInt64) UnmarshalJSON(b []byte) error {
	s := strings.TrimSpace(string(b))
	if s == "" || s == "null" {
		*f = 0
		return nil
	}
	if len(s) >= 2 && s[0] == '"' && s[len(s)-1] == '"' {
		s = s[1 : len(s)-1]
	}
	if s == "" {
		*f = 0
		return nil
	}
	v, err := strconv.ParseInt(s, 10, 64)
	if err != nil {
		// Handle floats like "123.45" gracefully
		if fv, fErr := strconv.ParseFloat(s, 64); fErr == nil {
			*f = flexInt64(fv)
			return nil
		}
		return err
	}
	*f = flexInt64(v)
	return nil
}

// flexUint64 unmarshals either a JSON number or a quoted numeric string into uint64.
type flexUint64 uint64

func (f *flexUint64) UnmarshalJSON(b []byte) error {
	s := strings.TrimSpace(string(b))
	if s == "" || s == "null" {
		*f = 0
		return nil
	}
	if len(s) >= 2 && s[0] == '"' && s[len(s)-1] == '"' {
		s = s[1 : len(s)-1]
	}
	if s == "" {
		*f = 0
		return nil
	}
	v, err := strconv.ParseUint(s, 10, 64)
	if err != nil {
		if fv, fErr := strconv.ParseFloat(s, 64); fErr == nil && fv >= 0 {
			*f = flexUint64(fv)
			return nil
		}
		return err
	}
	*f = flexUint64(v)
	return nil
}

// SystemInfo holds router CPU, RAM, swap, uptime, and conntrack counts from RCI `show/system`.
type SystemInfo struct {
	CPULoad     int
	MemUsedKB   int64
	MemTotalKB  int64
	SwapUsedKB  int64
	SwapTotalKB int64
	UptimeSec   int64
	ConnUsed    int
	ConnTotal   int
}

// System reads router CPU/RAM/uptime/conntrack metrics from RCI `show/system`.
func (c *Client) System() (SystemInfo, error) {
	var raw struct {
		CPULoad    flexInt64 `json:"cpuload"`
		Memory     string    `json:"memory"`
		Swap       string    `json:"swap"`
		MemTotal   flexInt64 `json:"memtotal"`
		MemFree    flexInt64 `json:"memfree"`
		MemBuffers flexInt64 `json:"membuffers"`
		MemCache   flexInt64 `json:"memcache"`
		Uptime     flexInt64 `json:"uptime"`
		ConnTotal  flexInt64 `json:"conntotal"`
		ConnFree   flexInt64 `json:"connfree"`
	}
	if err := c.get("show/system", &raw); err != nil {
		return SystemInfo{}, err
	}

	info := SystemInfo{
		CPULoad:    int(raw.CPULoad),
		MemTotalKB: int64(raw.MemTotal),
		UptimeSec:  int64(raw.Uptime),
		ConnTotal:  int(raw.ConnTotal),
	}
	if info.CPULoad < 0 {
		info.CPULoad = 0
	}
	if info.CPULoad > 100 {
		info.CPULoad = 100
	}

	if used, total, ok := parsePairKB(raw.Memory); ok {
		info.MemUsedKB = used
		if total > 0 {
			info.MemTotalKB = total
		}
	} else if info.MemTotalKB > 0 {
		avail := int64(raw.MemFree) + int64(raw.MemBuffers) + int64(raw.MemCache)
		used := info.MemTotalKB - avail
		if used < 0 {
			used = 0
		}
		info.MemUsedKB = used
	}

	if used, total, ok := parsePairKB(raw.Swap); ok {
		info.SwapUsedKB = used
		info.SwapTotalKB = total
	}

	if raw.ConnTotal > 0 {
		used := int(raw.ConnTotal - raw.ConnFree)
		if used < 0 {
			used = 0
		}
		info.ConnUsed = used
	}

	return info, nil
}

func parsePairKB(s string) (used, total int64, ok bool) {
	parts := strings.Split(strings.TrimSpace(s), "/")
	if len(parts) != 2 {
		return 0, 0, false
	}
	u, err1 := strconv.ParseInt(strings.TrimSpace(parts[0]), 10, 64)
	t, err2 := strconv.ParseInt(strings.TrimSpace(parts[1]), 10, 64)
	if err1 != nil || err2 != nil || t <= 0 {
		return 0, 0, false
	}
	if u < 0 {
		u = 0
	}
	return u, t, true
}

// VersionInfo holds static router model and KeeneticOS version from RCI `show/version`.
type VersionInfo struct {
	Model    string
	Firmware string
	Arch     string
}

// Version reads router model and firmware version from RCI `show/version`.
func (c *Client) Version() (VersionInfo, error) {
	var raw struct {
		Release string `json:"release"`
		Title   string `json:"title"`
		Device  string `json:"device"`
		Model   string `json:"model"`
		HWID    string `json:"hw_id"`
		Arch    string `json:"arch"`
	}
	if err := c.get("show/version", &raw); err != nil {
		return VersionInfo{}, err
	}

	model := strings.TrimSpace(raw.Device)
	if model == "" {
		model = strings.TrimSpace(raw.Model)
	}
	if hw := strings.TrimSpace(raw.HWID); hw != "" && model != "" && !strings.Contains(model, hw) {
		model = fmt.Sprintf("%s (%s)", model, hw)
	}
	fw := strings.TrimSpace(raw.Title)
	if fw == "" {
		fw = strings.TrimSpace(raw.Release)
	}
	return VersionInfo{
		Model:    model,
		Firmware: fw,
		Arch:     strings.TrimSpace(raw.Arch),
	}, nil
}

// WANDetails describes the active default-gateway WAN interface.
type WANDetails struct {
	ID    string
	Label string
}

// WANInfo finds the active default-gateway WAN interface ID and human label.
func (c *Client) WANInfo() (WANDetails, error) {
	var ifaces map[string]struct {
		DefaultGW     bool   `json:"defaultgw"`
		Global        bool   `json:"global"`
		Description   string `json:"description"`
		InterfaceName string `json:"interface-name"`
		Connected     string `json:"connected"`
	}
	if err := c.get("show/interface", &ifaces); err != nil {
		return WANDetails{}, err
	}

	var fallback WANDetails
	for id, iface := range ifaces {
		if !iface.DefaultGW || !iface.Global {
			continue
		}
		label := strings.TrimSpace(iface.Description)
		if label == "" {
			label = strings.TrimSpace(iface.InterfaceName)
		}
		if label == "" {
			label = id
		}
		details := WANDetails{ID: id, Label: label}
		if strings.EqualFold(iface.Connected, "yes") {
			return details, nil
		}
		if fallback.ID == "" {
			fallback = details
		}
	}
	if fallback.ID != "" {
		return fallback, nil
	}
	return WANDetails{}, fmt.Errorf("не найден активный WAN-интерфейс")
}

// InterfaceStat holds live byte counters and speeds (in bytes/sec) from `show/interface/stat`.
type InterfaceStat struct {
	RxBytes    uint64
	TxBytes    uint64
	RxSpeedBps uint64
	TxSpeedBps uint64
}

// InterfaceStats reads traffic counters and current speed for a Keenetic interface.
func (c *Client) InterfaceStats(name string) (InterfaceStat, error) {
	if strings.TrimSpace(name) == "" {
		return InterfaceStat{}, fmt.Errorf("не указан интерфейс")
	}
	var raw struct {
		RxBytes flexUint64 `json:"rxbytes"`
		TxBytes flexUint64 `json:"txbytes"`
		RxSpeed flexUint64 `json:"rxspeed"`
		TxSpeed flexUint64 `json:"txspeed"`
	}
	path := "show/interface/stat?name=" + url.QueryEscape(name)
	if err := c.get(path, &raw); err != nil {
		return InterfaceStat{}, err
	}
	return InterfaceStat{
		RxBytes:    uint64(raw.RxBytes),
		TxBytes:    uint64(raw.TxBytes),
		RxSpeedBps: uint64(raw.RxSpeed),
		TxSpeedBps: uint64(raw.TxSpeed),
	}, nil
}

var _ json.Unmarshaler = (*flexInt64)(nil)
var _ json.Unmarshaler = (*flexUint64)(nil)
