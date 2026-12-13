package keenetic

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestSystemVersionAndInterfaceStats(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/rci/show/system":
			w.Write([]byte(`{
				"cpuload": 23,
				"memory": "58420/131072",
				"swap": "1024/65536",
				"memtotal": 131072,
				"memfree": 38240,
				"membuffers": 4120,
				"memcache": 30292,
				"uptime": "412890",
				"conntotal": 16384,
				"connfree": 15980
			}`))
		case "/rci/show/version":
			w.Write([]byte(`{
				"device": "Keenetic Giga SE",
				"hw_id": "KN-2410",
				"title": "4.2.1",
				"arch": "mips"
			}`))
		case "/rci/show/interface":
			w.Write([]byte(`{
				"GigabitEthernet1": {
					"defaultgw": true,
					"global": true,
					"connected": "yes",
					"description": "ISP"
				},
				"Bridge0": {
					"defaultgw": false,
					"global": false,
					"description": "Home"
				}
			}`))
		case "/rci/show/interface/stat":
			if r.URL.Query().Get("name") != "GigabitEthernet1" {
				http.Error(w, "wrong name", http.StatusBadRequest)
				return
			}
			w.Write([]byte(`{
				"rxbytes": 1234567890,
				"txbytes": 987654321,
				"rxspeed": 5242880,
				"txspeed": 1048576
			}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	c := NewClient(srv.URL, "")

	sys, err := c.System()
	if err != nil {
		t.Fatalf("System(): %v", err)
	}
	if sys.CPULoad != 23 || sys.MemUsedKB != 58420 || sys.MemTotalKB != 131072 || sys.SwapUsedKB != 1024 || sys.SwapTotalKB != 65536 || sys.UptimeSec != 412890 || sys.ConnUsed != 404 || sys.ConnTotal != 16384 {
		t.Fatalf("unexpected SystemInfo: %+v", sys)
	}

	ver, err := c.Version()
	if err != nil {
		t.Fatalf("Version(): %v", err)
	}
	if ver.Model != "Keenetic Giga SE (KN-2410)" || ver.Firmware != "4.2.1" || ver.Arch != "mips" {
		t.Fatalf("unexpected VersionInfo: %+v", ver)
	}

	wan, err := c.WANInfo()
	if err != nil {
		t.Fatalf("WANInfo(): %v", err)
	}
	if wan.ID != "GigabitEthernet1" || wan.Label != "ISP" {
		t.Fatalf("unexpected WANInfo: %+v", wan)
	}

	stat, err := c.InterfaceStats(wan.ID)
	if err != nil {
		t.Fatalf("InterfaceStats(): %v", err)
	}
	if stat.RxBytes != 1234567890 || stat.TxBytes != 987654321 || stat.RxSpeedBps != 5242880 || stat.TxSpeedBps != 1048576 {
		t.Fatalf("unexpected InterfaceStat: %+v", stat)
	}
}
