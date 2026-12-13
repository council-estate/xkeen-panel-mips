package api

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"xkeen-panel/internal/keenetic"
	"xkeen-panel/internal/xkeen"
)

// SystemMetrics holds lightweight router diagnostics for the Home dashboard.
// Collected strictly on demand (no background polling) with a short 2s cache.
type SystemMetrics struct {
	Model    string `json:"model,omitempty"`
	Firmware string `json:"firmware,omitempty"`
	Arch     string `json:"arch,omitempty"`

	CPUPercent int     `json:"cpu_percent"`
	Load1      float64 `json:"load_1,omitempty"`
	Load5      float64 `json:"load_5,omitempty"`
	Load15     float64 `json:"load_15,omitempty"`

	MemUsedKB   int64 `json:"mem_used_kb"`
	MemTotalKB  int64 `json:"mem_total_kb"`
	MemPercent  int   `json:"mem_percent"`
	SwapUsedKB  int64 `json:"swap_used_kb,omitempty"`
	SwapTotalKB int64 `json:"swap_total_kb,omitempty"`

	UptimeSec int64 `json:"uptime_sec"`

	ConnUsed  int `json:"conn_used,omitempty"`
	ConnTotal int `json:"conn_total,omitempty"`

	WANName    string `json:"wan_name,omitempty"`
	RxSpeedBps uint64 `json:"rx_speed_bps"`
	TxSpeedBps uint64 `json:"tx_speed_bps"`
	RxBytes    uint64 `json:"rx_bytes,omitempty"`
	TxBytes    uint64 `json:"tx_bytes,omitempty"`

	DiskUsedMB  int64 `json:"disk_used_mb,omitempty"`
	DiskTotalMB int64 `json:"disk_total_mb,omitempty"`
	DiskFreeMB  int64 `json:"disk_free_mb,omitempty"`
	DiskPercent int   `json:"disk_percent,omitempty"`

	CoreName   string `json:"core_name,omitempty"`
	CoreRSSKB  int64  `json:"core_rss_kb,omitempty"`
	PanelRSSKB int64  `json:"panel_rss_kb,omitempty"`
}

type SystemMetricsHandler struct {
	detector *xkeen.Detector
	rciAddr  string
	dataDir  string

	mu            sync.Mutex
	cached        *SystemMetrics
	cachedAt      time.Time
	versionCached *keenetic.VersionInfo
	wanCached     *keenetic.WANDetails
	wanAt         time.Time

	prevRxBytes  uint64
	prevTxBytes  uint64
	prevNetAt    time.Time
	prevCPUTotal uint64
	prevCPUIdle  uint64

	corePID     int
	corePIDName string
}

func NewSystemMetricsHandler(det *xkeen.Detector, rciAddr, dataDir string) *SystemMetricsHandler {
	return &SystemMetricsHandler{
		detector: det,
		rciAddr:  rciAddr,
		dataDir:  dataDir,
	}
}

func (h *SystemMetricsHandler) client() *keenetic.Client {
	token := ""
	if settings, err := xkeen.ReadSettings(h.detector.Runtime().XkeenJSON); err == nil {
		token, _ = settings["rci_token"].(string)
	}
	return keenetic.NewClient(h.rciAddr, token)
}

// HandleMetrics — GET /api/system/metrics
func (h *SystemMetricsHandler) HandleMetrics(w http.ResponseWriter, r *http.Request) {
	h.mu.Lock()
	defer h.mu.Unlock()

	now := time.Now()
	if h.cached != nil && now.Sub(h.cachedAt) < 2*time.Second {
		writeJSON(w, http.StatusOK, h.cached)
		return
	}

	m := h.collect(now)
	h.cached = m
	h.cachedAt = now
	writeJSON(w, http.StatusOK, m)
}

func (h *SystemMetricsHandler) collect(now time.Time) *SystemMetrics {
	m := &SystemMetrics{}
	c := h.client()

	// 1. Static router identity (fetched once)
	if h.versionCached == nil {
		if v, err := c.Version(); err == nil && (v.Model != "" || v.Firmware != "") {
			h.versionCached = &v
		}
	}
	if h.versionCached != nil {
		m.Model = h.versionCached.Model
		m.Firmware = h.versionCached.Firmware
		m.Arch = h.versionCached.Arch
	}

	// 2. CPU, RAM, swap, uptime, conntrack from Keenetic RCI (with /proc fallback)
	if sys, err := c.System(); err == nil {
		m.CPUPercent = sys.CPULoad
		m.MemUsedKB = sys.MemUsedKB
		m.MemTotalKB = sys.MemTotalKB
		m.SwapUsedKB = sys.SwapUsedKB
		m.SwapTotalKB = sys.SwapTotalKB
		m.UptimeSec = sys.UptimeSec
		m.ConnUsed = sys.ConnUsed
		m.ConnTotal = sys.ConnTotal
	} else {
		m.CPUPercent = h.readProcCPU()
		m.MemUsedKB, m.MemTotalKB = readProcMemKB()
		m.UptimeSec = readProcUptime()
		m.ConnUsed, m.ConnTotal = readProcConntrack()
	}

	if m.MemTotalKB > 0 {
		pct := int((m.MemUsedKB * 100) / m.MemTotalKB)
		if pct < 0 {
			pct = 0
		}
		if pct > 100 {
			pct = 100
		}
		m.MemPercent = pct
	}

	// 3. Load average from /proc/loadavg (tiny 40-byte virtual file)
	m.Load1, m.Load5, m.Load15 = readProcLoadAvg()

	// 4. WAN speed & session traffic from Keenetic RCI
	if h.wanCached == nil || now.Sub(h.wanAt) > 60*time.Second {
		if wan, err := c.WANInfo(); err == nil && wan.ID != "" {
			h.wanCached = &wan
			h.wanAt = now
		}
	}
	if h.wanCached != nil {
		m.WANName = h.wanCached.Label
		if stat, err := c.InterfaceStats(h.wanCached.ID); err == nil {
			m.RxBytes = stat.RxBytes
			m.TxBytes = stat.TxBytes
			m.RxSpeedBps = stat.RxSpeedBps
			m.TxSpeedBps = stat.TxSpeedBps

			// Fallback speed delta if firmware omits rxspeed/txspeed while counters move
			if !h.prevNetAt.IsZero() && m.RxSpeedBps == 0 && m.TxSpeedBps == 0 {
				dt := now.Sub(h.prevNetAt).Seconds()
				if dt >= 0.5 && dt <= 15 {
					if stat.RxBytes > h.prevRxBytes {
						m.RxSpeedBps = uint64(float64(stat.RxBytes-h.prevRxBytes) / dt)
					}
					if stat.TxBytes > h.prevTxBytes {
						m.TxSpeedBps = uint64(float64(stat.TxBytes-h.prevTxBytes) / dt)
					}
				}
			}
			h.prevRxBytes = stat.RxBytes
			h.prevTxBytes = stat.TxBytes
			h.prevNetAt = now
		}
	}

	// 5. Entware USB drive (/opt) usage via single Statfs syscall
	diskPath := "/opt"
	if _, err := os.Stat(diskPath); err != nil && h.dataDir != "" {
		diskPath = h.dataDir
	}
	if used, total, free, ok := diskUsageMB(diskPath); ok {
		m.DiskUsedMB = used
		m.DiskTotalMB = total
		m.DiskFreeMB = free
		if total > 0 {
			m.DiskPercent = int((used * 100) / total)
		}
	}

	// 6. Panel & proxy core (xray/mihomo) RSS memory from /proc (cached PID)
	m.PanelRSSKB = readProcRSSKB(os.Getpid())
	rt := h.detector.Runtime()
	coreName := rt.Core
	if coreName == "" {
		coreName = xkeen.CoreXray
	}
	if rss := h.readCoreRSSKB(coreName); rss > 0 {
		m.CoreName = coreName
		m.CoreRSSKB = rss
	}

	return m
}

func (h *SystemMetricsHandler) readCoreRSSKB(name string) int64 {
	if h.corePID > 0 && h.corePIDName == name {
		if commMatches(h.corePID, name) {
			if rss := readProcRSSKB(h.corePID); rss > 0 {
				return rss
			}
		}
		h.corePID = 0
		h.corePIDName = ""
	}

	entries, err := os.ReadDir("/proc")
	if err != nil {
		return 0
	}
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		pid, err := strconv.Atoi(e.Name())
		if err != nil || pid <= 0 {
			continue
		}
		if commMatches(pid, name) {
			if rss := readProcRSSKB(pid); rss > 0 {
				h.corePID = pid
				h.corePIDName = name
				return rss
			}
		}
	}
	return 0
}

func commMatches(pid int, name string) bool {
	raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/comm", pid))
	if err != nil {
		return false
	}
	comm := strings.ToLower(strings.TrimSpace(string(raw)))
	want := strings.ToLower(name)
	return comm == want || strings.HasPrefix(comm, want+"_") || strings.HasPrefix(comm, want+"-")
}

func readProcRSSKB(pid int) int64 {
	raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/status", pid))
	if err != nil {
		return 0
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.HasPrefix(line, "VmRSS:") {
			fields := strings.Fields(line)
			if len(fields) >= 2 {
				if kb, err := strconv.ParseInt(fields[1], 10, 64); err == nil {
					return kb
				}
			}
			break
		}
	}
	return 0
}

func readProcLoadAvg() (l1, l5, l15 float64) {
	raw, err := os.ReadFile("/proc/loadavg")
	if err != nil {
		return 0, 0, 0
	}
	fields := strings.Fields(string(raw))
	if len(fields) < 3 {
		return 0, 0, 0
	}
	l1, _ = strconv.ParseFloat(fields[0], 64)
	l5, _ = strconv.ParseFloat(fields[1], 64)
	l15, _ = strconv.ParseFloat(fields[2], 64)
	return l1, l5, l15
}

func readProcUptime() int64 {
	raw, err := os.ReadFile("/proc/uptime")
	if err != nil {
		return 0
	}
	fields := strings.Fields(string(raw))
	if len(fields) == 0 {
		return 0
	}
	v, err := strconv.ParseFloat(fields[0], 64)
	if err != nil {
		return 0
	}
	return int64(v)
}

func readProcMemKB() (used, total int64) {
	raw, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return 0, 0
	}
	var memTotal, memAvail, memFree, buffers, cached int64
	hasAvail := false
	for _, line := range strings.Split(string(raw), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		v, err := strconv.ParseInt(fields[1], 10, 64)
		if err != nil {
			continue
		}
		switch fields[0] {
		case "MemTotal:":
			memTotal = v
		case "MemAvailable:":
			memAvail = v
			hasAvail = true
		case "MemFree:":
			memFree = v
		case "Buffers:":
			buffers = v
		case "Cached:":
			cached = v
		}
	}
	if memTotal <= 0 {
		return 0, 0
	}
	if hasAvail {
		used = memTotal - memAvail
	} else {
		used = memTotal - memFree - buffers - cached
	}
	if used < 0 {
		used = 0
	}
	return used, memTotal
}

func (h *SystemMetricsHandler) readProcCPU() int {
	raw, err := os.ReadFile("/proc/stat")
	if err != nil {
		return 0
	}
	line := strings.SplitN(string(raw), "\n", 2)[0]
	fields := strings.Fields(line)
	if len(fields) < 5 || fields[0] != "cpu" {
		return 0
	}
	var total, idle uint64
	for i := 1; i < len(fields); i++ {
		v, err := strconv.ParseUint(fields[i], 10, 64)
		if err != nil {
			continue
		}
		total += v
		if i == 4 || i == 5 {
			idle += v
		}
	}
	pct := 0
	if h.prevCPUTotal > 0 && total > h.prevCPUTotal {
		dt := total - h.prevCPUTotal
		di := idle - h.prevCPUIdle
		if dt > 0 && dt >= di {
			pct = int(((dt - di) * 100) / dt)
		}
	}
	h.prevCPUTotal = total
	h.prevCPUIdle = idle
	return pct
}

func readProcConntrack() (used, total int) {
	readInt := func(p string) int {
		raw, err := os.ReadFile(filepath.Clean(p))
		if err != nil {
			return 0
		}
		v, _ := strconv.Atoi(strings.TrimSpace(string(raw)))
		return v
	}
	used = readInt("/proc/sys/net/netfilter/nf_conntrack_count")
	total = readInt("/proc/sys/net/netfilter/nf_conntrack_max")
	return used, total
}
